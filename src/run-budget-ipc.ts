import { createServer, createConnection, type Server } from 'node:net';
import { randomUUID } from 'node:crypto';
import { RunBudgetLedger, type BudgetCategory, type RunBudgetConfig } from './run-budget.js';

export interface BudgetEndpoint { port: number; token: string }
type Command =
  | { action: 'generation' }
  | { action: 'reserve'; generation: string; id: string; category: BudgetCategory; maximum?: number }
  | { action: 'dispatch' | 'cancel'; generation: string; id: string }
  | { action: 'settle'; generation: string; id: string; cost?: number };

/** One coordinator owns all mutation; every request is serialized by the JS event loop. */
export async function startBudgetCoordinator(config: RunBudgetConfig) {
  let ledger = new RunBudgetLedger(config), generation = randomUUID();
  const token = randomUUID();
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (part: string) => {
      buffer += part;
      if (buffer.length > 65536) { socket.destroy(); return; }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      socket.removeAllListeners('data');
      try {
        const message = JSON.parse(buffer.slice(0, newline)) as Command & { token: string };
        if (message.token !== token) throw Error('Invalid coordinator token');
        if (message.action === 'generation') {
          socket.end(JSON.stringify({ ok: true, generation }) + '\n');
          return;
        }
        if (message.generation !== generation) throw Error('Stale budget generation');
        switch (message.action) {
          case 'reserve': ledger.reserve(message.id, message.category, message.maximum); break;
          case 'dispatch': ledger.dispatch(message.id); break;
          case 'cancel': ledger.cancel(message.id); break;
          case 'settle': ledger.settle(message.id, message.cost); break;
          default: throw Error('Invalid budget operation');
        }
        socket.end(JSON.stringify({ ok: true }) + '\n');
      } catch (error) {
        socket.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Unable to start budget coordinator');
  return {
    endpoint: { port: address.port, token },
    snapshot: () => ledger.snapshot(),
    reset() { ledger = new RunBudgetLedger(config); generation = randomUUID(); },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

export async function budgetRequest(endpoint: BudgetEndpoint, command: Command) {
  return new Promise<{ generation?: string }>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: endpoint.port });
    let buffer = '', finished = false;
    const fail = (error: Error) => { if (!finished) { finished = true; socket.destroy(); reject(error); } };
    socket.setTimeout(10000, () => fail(Error('Budget coordinator timed out')));
    socket.on('error', fail);
    socket.on('close', () => fail(Error('Budget coordinator connection closed')));
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({ ...command, token: endpoint.token }) + '\n'));
    socket.on('data', (part: string) => {
      buffer += part;
      if (buffer.length > 65536) return fail(Error('Invalid budget coordinator response'));
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const result = JSON.parse(buffer.slice(0, end)) as { ok: boolean; error?: string; generation?: string };
        if (result.ok !== true) return fail(Error(result.error ?? 'Budget coordinator rejected request'));
        finished = true; socket.end(); resolve(result);
      } catch { fail(Error('Invalid budget coordinator response')); }
    });
  });
}
