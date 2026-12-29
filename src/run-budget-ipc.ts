// Connects test workers to the run budget that the CLI keeps: one short local connection per message.
import { randomUUID } from 'node:crypto';
import { createConnection, createServer, type Socket } from 'node:net';
import { z } from 'zod';
import type { Budget } from './budget-ledger.js';
import { errorMessage } from './records.js';
import { BudgetBlockedError, RunBudgetCounter, type RunBudget } from './run-budget.js';

/** Where a worker finds the run budget. */
export interface BudgetEndpoint {
  port: number;
  token: string;
}

const messageSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), token: z.string() }),
  z.strictObject({ action: z.literal('charge'), token: z.string(), cost: z.number().nonnegative().optional() }),
]);
type Message = { action: 'start' } | { action: 'charge'; cost?: number };
type Reply = { ok: true } | { ok: false; blocked: boolean; error: string };

const MAX_LINE = 65536;
const REPLY_TIMEOUT_MS = 10000;

/** Calls `use` with the first line a socket receives. A longer line than any message closes it. */
function onLine(socket: Socket, use: (line: string) => void) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', function read(part: string) {
    buffer += part;
    const end = buffer.indexOf('\n');
    if (end < 0) {
      if (buffer.length > MAX_LINE) socket.destroy();
      return;
    }
    socket.off('data', read);
    use(buffer.slice(0, end));
  });
}

/** Keeps the run's count in this process. Node handles one message at a time, so no count is lost. */
export async function serveRunBudget(limit: Budget) {
  let counter = new RunBudgetCounter(limit);
  let token = randomUUID();
  const sockets = new Set<Socket>();
  const handle = (line: string): Reply => {
    try {
      const message = messageSchema.parse(JSON.parse(line));
      if (message.token !== token) throw Error('Invalid run budget token');
      if (message.action === 'start') counter.start();
      else counter.charge(message.cost);
      return { ok: true };
    } catch (error) {
      return { ok: false, blocked: error instanceof BudgetBlockedError, error: errorMessage(error) };
    }
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    onLine(socket, (line) => socket.end(JSON.stringify(handle(line)) + '\n'));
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
  if (!address || typeof address === 'string') throw Error('Unable to start the run budget');
  return {
    get endpoint(): BudgetEndpoint {
      return { port: address.port, token };
    },
    snapshot: () => counter.snapshot(),
    /** Retire old worker credentials so even late replies cannot charge the next run. */
    reset() {
      token = randomUUID();
      counter = new RunBudgetCounter(limit);
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

function send({ port, token }: BudgetEndpoint, message: Message) {
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const lost = (why: string) => {
      reject(Error('Lost the run budget: ' + why));
      socket.destroy();
    };
    socket.setTimeout(REPLY_TIMEOUT_MS, () => lost('no reply'));
    socket.on('error', (error) => lost(error.message));
    // Does nothing once a reply settled the promise.
    socket.on('close', () => lost('connection closed'));
    socket.on('connect', () => socket.write(JSON.stringify({ ...message, token }) + '\n'));
    onLine(socket, (line) => {
      try {
        const reply = JSON.parse(line) as Reply;
        if (reply.ok) resolve();
        else reject(reply.blocked ? new BudgetBlockedError(reply.error) : Error(reply.error));
        socket.end();
      } catch {
        lost('invalid reply');
      }
    });
  });
}

/** The run budget as a test worker sees it. A lost connection fails the call, so nothing goes uncounted. */
export function connectRunBudget(endpoint: BudgetEndpoint): RunBudget {
  return {
    start: () => send(endpoint, { action: 'start' }),
    charge: (cost) => send(endpoint, { action: 'charge', cost }),
  };
}
