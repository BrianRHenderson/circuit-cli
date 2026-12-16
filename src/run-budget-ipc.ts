import { errorMessage } from './records.js';
import { createServer, createConnection, type Server } from 'node:net';
import { randomUUID } from 'node:crypto';
import {
  BudgetBlockedError,
  RunBudgetLedger,
  type BudgetCategory,
  type RunBudgetConfig,
} from './run-budget.js';

export interface BudgetEndpoint {
  port: number;
  token: string;
}
type Command =
  | { action: 'generation' }
  | { action: 'halt'; generation?: string }
  | {
      action: 'reserve';
      generation: string;
      id: string;
      category: BudgetCategory;
      maximum?: number;
    }
  | { action: 'dispatch' | 'cancel'; generation: string; id: string }
  | { action: 'settle'; generation: string; id: string; cost?: number }
  | { action: 'appeal' | 'release-appeal'; generation: string };

/** One coordinator owns all mutation; every request is serialized by the JS event loop. */
export async function startBudgetCoordinator(config: RunBudgetConfig) {
  let ledger = new RunBudgetLedger(config),
    generation = randomUUID();
  const token = randomUUID();
  const sockets = new Set<import('node:net').Socket>();
  const sessions = new Set<import('node:net').Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    let sessionGeneration: string | undefined;
    let plannedClose = false;
    socket.on('close', () => {
      sockets.delete(socket);
      sessions.delete(socket);
      if (sessionGeneration === generation && !plannedClose) ledger.halt('Budget worker session lost');
    });
    socket.on('error', () => {});
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (part: string) => {
      buffer += part;
      if (buffer.length > 65536) {
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      socket.removeAllListeners('data');
      try {
        const message = JSON.parse(buffer.slice(0, newline)) as (Command | { action: 'watch' }) & {
          token: string;
        };
        if (message.token !== token) throw Error('Invalid coordinator token');
        if (message.action === 'watch') {
          sessionGeneration = generation;
          sessions.add(socket);
          socket.write(JSON.stringify({ ok: true, generation }) + '\n');
          let closeBuffer = '';
          socket.on('data', (part: string) => {
            closeBuffer += part;
            if (closeBuffer.length > 1024) {
              socket.destroy();
              return;
            }
            if (!closeBuffer.includes('\n')) return;
            if (closeBuffer.trim() === JSON.stringify({ action: 'close' })) {
              plannedClose = true;
              socket.end(JSON.stringify({ ok: true }) + '\n');
            } else socket.destroy();
          });
          return;
        }
        if (message.action === 'generation') {
          socket.end(JSON.stringify({ ok: true, generation }) + '\n');
          return;
        }
        if (message.action === 'halt') {
          if (message.generation !== undefined && message.generation !== generation)
            throw Error('Stale budget generation');
          ledger.halt('Budget coordinator connection lost');
          socket.end(JSON.stringify({ ok: true }) + '\n');
          return;
        }
        if (message.generation !== generation) throw Error('Stale budget generation');
        if (message.action === 'appeal') {
          socket.end(JSON.stringify({ ok: true, admitted: ledger.admitAppeal() }) + '\n');
          return;
        }
        if (message.action === 'release-appeal') {
          ledger.releaseAppeal();
          socket.end(JSON.stringify({ ok: true }) + '\n');
          return;
        }
        switch (message.action) {
          case 'reserve':
            ledger.reserve(message.id, message.category, message.maximum);
            break;
          case 'dispatch':
            ledger.dispatch(message.id);
            break;
          case 'cancel':
            ledger.cancel(message.id);
            break;
          case 'settle':
            ledger.settle(message.id, message.cost);
            break;
          default:
            throw Error('Invalid budget operation');
        }
        socket.end(JSON.stringify({ ok: true }) + '\n');
      } catch (error) {
        socket.end(
          JSON.stringify({
            ok: false,
            blocked: error instanceof BudgetBlockedError,
            error: errorMessage(error),
          }) + '\n',
        );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.unref();
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Unable to start budget coordinator');
  return {
    endpoint: { port: address.port, token },
    snapshot: () => ledger.snapshot(),
    reset() {
      ledger = new RunBudgetLedger(config);
      generation = randomUUID();
      for (const socket of sessions) socket.destroy();
      sessions.clear();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

class CoordinatorConnectionError extends Error {}
async function exchange(endpoint: BudgetEndpoint, command: Command) {
  return new Promise<{ generation?: string; admitted?: boolean }>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: endpoint.port });
    let buffer = '',
      finished = false;
    const fail = (error: Error) => {
      if (!finished) {
        finished = true;
        socket.destroy();
        reject(error);
      }
    };
    socket.setTimeout(10000, () => fail(new CoordinatorConnectionError('Budget coordinator timed out')));
    socket.on('error', (error) => fail(new CoordinatorConnectionError(error.message)));
    socket.on('close', () => fail(new CoordinatorConnectionError('Budget coordinator connection closed')));
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({ ...command, token: endpoint.token }) + '\n'));
    socket.on('data', (part: string) => {
      buffer += part;
      if (buffer.length > 65536)
        return fail(new CoordinatorConnectionError('Invalid budget coordinator response'));
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const result = JSON.parse(buffer.slice(0, end)) as {
          ok: boolean;
          blocked?: boolean;
          error?: string;
          generation?: string;
          admitted?: boolean;
        };
        if (result.ok !== true)
          return fail(
            result.blocked
              ? new BudgetBlockedError(result.error ?? 'Budget blocked')
              : Error(result.error ?? 'Budget coordinator rejected request'),
          );
        finished = true;
        socket.end();
        resolve(result);
      } catch {
        fail(new CoordinatorConnectionError('Invalid budget coordinator response'));
      }
    });
  });
}

export async function budgetRequest(endpoint: BudgetEndpoint, command: Command) {
  try {
    return await exchange(endpoint, command);
  } catch (error) {
    if (error instanceof CoordinatorConnectionError && command.action !== 'halt') {
      try {
        await exchange(endpoint, {
          action: 'halt',
          generation: 'generation' in command ? command.generation : undefined,
        });
      } catch {
        /* A coordinator that is unreachable cannot admit more requests. */
      }
    }
    throw error;
  }
}

/** A generation-bound lease; unexpected loss is latched by worker and coordinator. */
export async function startBudgetSession(endpoint: BudgetEndpoint) {
  const socket = createConnection({ host: '127.0.0.1', port: endpoint.port });
  socket.setEncoding('utf8');
  let buffer = '',
    lost = false,
    closing = false;
  const ready = new Promise<string>((resolve, reject) => {
    const fail = (error: Error) => {
      lost = true;
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(Error('Budget session timed out'));
      socket.destroy();
    }, 10000);
    socket.once('error', fail);
    socket.once('connect', () =>
      socket.write(JSON.stringify({ action: 'watch', token: endpoint.token }) + '\n'),
    );
    socket.on('data', (part: string) => {
      buffer += part;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, end)) as { ok: boolean; generation?: string };
        buffer = buffer.slice(end + 1);
        if (!response.ok || !response.generation) throw Error('Invalid budget session');
        clearTimeout(timer);
        socket.removeAllListeners('data');
        socket.removeListener('error', fail);
        socket.on('error', () => {
          lost = true;
        });
        resolve(response.generation);
      } catch (error) {
        fail(error as Error);
        socket.destroy();
      }
    });
    socket.once('close', () => {
      clearTimeout(timer);
      if (!closing) fail(Error('Budget worker session lost'));
    });
  });
  const generation = await ready;
  return {
    generation,
    assertActive() {
      if (lost || closing || socket.destroyed) throw Error('Budget worker session lost');
    },
    async close() {
      if (socket.destroyed) {
        if (lost) throw Error('Budget worker session lost');
        return;
      }
      closing = true;
      await new Promise<void>((resolve, reject) => {
        let response = '',
          acknowledged = false;
        const timer = setTimeout(() => {
          socket.destroy();
          reject(Error('Budget session close timed out'));
        }, 10000);
        socket.on('data', (part: string) => {
          response += part;
          if (response.length > 1024) {
            socket.destroy();
            return;
          }
          const end = response.indexOf('\n');
          if (end < 0) return;
          try {
            acknowledged = JSON.parse(response.slice(0, end)).ok === true;
          } catch {
            socket.destroy();
          }
        });
        socket.once('close', () => {
          clearTimeout(timer);
          if (acknowledged) resolve();
          else reject(Error('Budget session close was not acknowledged'));
        });
        socket.write(JSON.stringify({ action: 'close' }) + '\n');
      });
    },
  };
}
