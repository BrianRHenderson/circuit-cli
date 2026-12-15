import { manifest } from './package.js';
import { budgetRequest } from './run-budget-ipc.js';
import { eventSchema } from './records.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BudgetLedger,
  createEnvironment,
  responseSchema,
  type Budget,
  type Environment,
  type MaybePromise,
  type ModelReply,
  type ModelResponse,
} from './controllers.js';
import {
  capabilitySchema,
  metadataSchema,
  messageSchema,
  metrics,
  serializeError,
  snapshot,
  unknownMetadata,
  usageSchema,
  validateExecution,
  type AgentEvent,
  type Capabilities,
  type CompletedExecution,
  type Execution,
  type Message,
  type Metadata,
  type Observation,
} from './records.js';
export * from './records.js';
export * from './controllers.js';

export interface Adapter<I, O> {
  name: string;
  capabilities: Capabilities;
  metadata?: Partial<Metadata>;
  /** Guaranteed upper bound for each model dispatch, in the run currency. */
  maxModelCallCost?: number;
  execute(input: I, context: ExecutionContext): MaybePromise<O>;
}
export type Agent<I, O> = ((input: I) => MaybePromise<O>) | Adapter<I, O>;
export interface ExecutionContext {
  readonly signal: AbortSignal;
  readonly history: readonly Message[];
  readonly mode: 'mock' | 'live';
  callTool<T = unknown>(name: string, input: unknown, parentId?: string): Promise<T>;
  callModel(input?: unknown, provider?: (signal: AbortSignal) => Promise<ModelReply>): Promise<ModelResponse>;
  observe(
    event: Extract<Observation, { type: 'message' | 'memory.read' | 'memory.write' | 'output' }>,
  ): string;
  readonly lastModelEventId: string | undefined;
}
export interface RunOptions<I> {
  input: I;
  timeout?: number;
  mode?: 'mock' | 'live';
  history?: readonly Message[];
  testId?: string;
  trial?: number;
  trialId?: string;
  turnId?: string;
  metadata?: Partial<Metadata>;
  signal?: AbortSignal;
  budget?: Budget;
}
export class ExecutionError extends Error {
  constructor(
    message: string,
    readonly execution: Execution,
  ) {
    super(message);
    this.name = 'ExecutionError';
  }
}
export function defineAdapter<I, O>(adapter: Adapter<I, O>): Adapter<I, O> {
  return adapter;
}
export function functionAdapter<I, O>(execute: (input: I) => MaybePromise<O>): Adapter<I, O> {
  return {
    name: 'function',
    capabilities: { tools: 'unavailable', models: 'unavailable' },
    execute: (input) => execute(input),
  };
}
export async function runAgent<I, O>(
  agent: Agent<I, O>,
  options: RunOptions<I>,
  env: Environment = createEnvironment(),
): Promise<CompletedExecution<I, O>> {
  const id = randomUUID(),
    start = performance.now(),
    startedAt = new Date().toISOString();
  const controller = new AbortController(),
    { signal } = controller,
    events: AgentEvent[] = [];
  let testId = 'standalone',
    trialId: string = randomUUID(),
    trial = 1,
    turnId: string | null = null,
    mode: 'mock' | 'live' = 'mock';
  let name = 'invalid',
    caps: Capabilities = { tools: 'unavailable', models: 'unavailable' },
    meta = unknownMetadata;
  let history: readonly Message[] = [],
    started: string | null = null,
    lastModel: string | undefined,
    closed = false;
  let status: Execution['status'] = 'completed',
    inputAvailable = false,
    input: I | undefined,
    output: O | undefined,
    failure: ReturnType<typeof serializeError> | undefined;
  let timer: NodeJS.Timeout | undefined,
    timedOut = false,
    external: AbortSignal | undefined;
  let fatal: Error | undefined;
  let adapterMaximum: number | undefined;
  const pending = new Map<string, (error: unknown) => void>();
  const ledgers = [...(env.budgets ?? [])];
  const now = () =>
    new Date(Math.max(Date.now(), Date.parse(events.at(-1)?.timestamp ?? startedAt))).toISOString();
  function record(event: Observation, parentId: string | null = started) {
    if (closed) throw Error('Execution has ended.');
    const eventId = randomUUID();
    try {
      if (parentId && !events.some((e) => e.id === parentId)) throw Error('Unknown event parent');
      const captured = snapshot({
        ...event,
        id: eventId,
        runId: id,
        sequence: events.length + 1,
        timestamp: now(),
        turnId,
        parentId,
      });
      eventSchema.parse(captured);
      events.push(captured);
      return eventId;
    } catch (error) {
      fatal = Error(serializeError(error).message);
      throw fatal;
    }
  }
  function cancel() {
    controller.abort(external?.reason);
  }
  function finishPending(error: unknown) {
    for (const end of pending.values()) end(error);
    pending.clear();
  }
  const context: ExecutionContext = {
    signal,
    get history() {
      return history;
    },
    get mode() {
      return mode;
    },
    get lastModelEventId() {
      return lastModel;
    },
    observe(event) {
      signal.throwIfAborted();
      if (event.type === 'message') {
        messageSchema.parse(event.message);
        if (!caps.messages || caps.messages === 'unavailable') caps = { ...caps, messages: 'partial' };
      } else if (event.type === 'memory.read' || event.type === 'memory.write') {
        z.string().trim().min(1).parse(event.name);
        if (!caps.memory || caps.memory === 'unavailable') caps = { ...caps, memory: 'partial' };
      } else if (event.type !== 'output') throw Error('Unsupported event type');
      return record(event);
    },
    async callTool<T>(toolName: string, args: unknown, parentId?: string) {
      signal.throwIfAborted();
      if (caps.tools === 'unavailable') caps = { ...caps, tools: 'partial' };
      const name = z.string().trim().min(1).parse(toolName),
        operationId = randomUUID();
      const request = record({ type: 'tool.requested', operationId, name, input: args }, parentId);
      const blocked = env.tools.blockedReason(name, mode);
      if (blocked) {
        record(
          {
            type: 'tool.blocked',
            operationId,
            name,
            error: serializeError(blocked),
          },
          request,
        );
        throw blocked;
      }
      const begin = record({ type: 'tool.started', operationId, name }, request);
      pending.set(operationId, (error) =>
        record(
          {
            type: 'tool.cancelled',
            operationId,
            name,
            error: serializeError(error),
          },
          begin,
        ),
      );
      try {
        const result = await env.tools.invoke(name, args, signal, mode);
        signal.throwIfAborted();
        record({ type: 'tool.succeeded', operationId, name, result }, begin);
        return result as T;
      } catch (error) {
        if (!closed)
          record(
            {
              type: signal.aborted ? 'tool.cancelled' : 'tool.failed',
              operationId,
              name,
              error: serializeError(error),
            },
            begin,
          );
        throw error;
      } finally {
        pending.delete(operationId);
      }
    },
    async callModel(prompt: unknown = null, provider?: (signal: AbortSignal) => Promise<ModelReply>) {
      signal.throwIfAborted();
      if (caps.models === 'unavailable') caps = { ...caps, models: 'partial' };
      const operationId = randomUUID(),
        request = record({
          type: 'model.requested',
          operationId,
          input: prompt,
        });
      pending.set(operationId, (error) =>
        record({ type: 'model.failed', operationId, error: serializeError(error) }, request),
      );
      const budgetId = JSON.stringify({
        run: env.runBudget?.generation,
        case: testId,
        trial,
        attempt: trialId,
        execution: id,
        category: 'agent',
        operation: operationId,
      });
      let responded = false,
        dispatched = false,
        settled = false;
      try {
        for (const ledger of ledgers)
          try {
            ledger.attempt();
          } catch (error) {
            fatal = error as Error;
          }
        if (fatal) throw fatal;
        let reserved = false;
        if (env.runBudget) {
          const { endpoint, generation } = env.runBudget;
          try {
            await budgetRequest(endpoint, {
              action: 'reserve',
              generation,
              id: budgetId,
              category: 'agent',
              maximum: adapterMaximum,
            });
          } catch (error) {
            fatal = error as Error;
            throw error;
          }
          reserved = true;
          if (signal.aborted) {
            await budgetRequest(endpoint, {
              action: 'cancel',
              generation,
              id: budgetId,
            });
            signal.throwIfAborted();
          }
          try {
            await budgetRequest(endpoint, {
              action: 'dispatch',
              generation,
              id: budgetId,
            });
            dispatched = true;
          } catch (error) {
            fatal = error as Error;
            throw error;
          }
        }
        for (const ledger of ledgers) ledger.dispatch();
        try {
          env.runBudget?.session?.assertActive();
        } catch (error) {
          fatal = error as Error;
          throw error;
        }
        signal.throwIfAborted();
        const reply = await (mode === 'live' && provider
          ? provider(signal)
          : env.model.invoke(prompt, signal, mode));
        signal.throwIfAborted();
        const result = responseSchema.parse(snapshot(reply.result)),
          usage = usageSchema.parse(snapshot(reply.usage ?? {}));
        if (reserved && env.runBudget) {
          try {
            await budgetRequest(env.runBudget.endpoint, {
              action: 'settle',
              generation: env.runBudget.generation,
              id: budgetId,
              cost:
                env.runBudget.enforcement !== 'soft' && usage.source === 'estimate' ? undefined : usage.cost,
            });
            settled = true;
          } catch (error) {
            fatal = error as Error;
            throw error;
          }
        }
        lastModel = record({ type: 'model.responded', operationId, result, usage }, request);
        responded = true;
        for (const ledger of ledgers)
          try {
            ledger.charge(usage.cost);
          } catch (error) {
            fatal = error as Error;
          }
        if (fatal) throw fatal;
        return result;
      } catch (error) {
        if (dispatched && !settled && env.runBudget) {
          try {
            await budgetRequest(env.runBudget.endpoint, {
              action: 'settle',
              generation: env.runBudget.generation,
              id: budgetId,
            });
          } catch (failure) {
            fatal = failure as Error;
          }
        }
        if (!closed && !responded)
          record({ type: 'model.failed', operationId, error: serializeError(error) }, request);
        throw error;
      } finally {
        pending.delete(operationId);
      }
    },
  };
  try {
    const adapter = typeof agent === 'function' ? functionAdapter(agent) : agent;
    name = z.string().trim().min(1).parse(adapter.name);
    adapterMaximum = adapter.maxModelCallCost;
    const identifier = z.string().trim().min(1);
    testId = identifier.parse(options.testId ?? name);
    trialId = identifier.parse(options.trialId ?? trialId);
    trial = z
      .int()
      .positive()
      .parse(options.trial ?? 1);
    turnId = identifier.nullable().parse(options.turnId ?? null);
    mode = z.enum(['mock', 'live']).parse(options.mode ?? 'mock');
    meta = metadataSchema.parse(
      snapshot({
        ...unknownMetadata,
        ...adapter.metadata,
        ...options.metadata,
      }),
    );
    const original = options.input;
    input = snapshot(original);
    inputAvailable = true;
    started = record({ type: 'agent.started', input });
    history = snapshot(z.array(messageSchema).parse(snapshot(options.history ?? [])));
    if (
      options.timeout !== undefined &&
      (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > 2147483647)
    )
      throw Error('Timeout must be a positive number of milliseconds no greater than 2147483647.');
    if (options.budget) ledgers.push(new BudgetLedger(options.budget));
    const declared = capabilitySchema.parse(snapshot(adapter.capabilities));
    if (mode === 'live' && !declared.live) throw Error('Live mode requires an explicit live adapter.');
    if (typeof adapter.execute !== 'function') throw Error('Adapter requires execute().');
    external = options.signal;
    external?.addEventListener('abort', cancel, { once: true });
    if (external?.aborted) cancel();
    signal.throwIfAborted();
    if (options.timeout !== undefined)
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(Error('Execution timed out after ' + options.timeout + 'ms'));
      }, options.timeout);
    caps = declared;
    const work = Promise.resolve().then(() => adapter.execute(original, context));
    const result = await Promise.race([
      work,
      new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      ),
    ]);
    signal.throwIfAborted();
    if (fatal) throw fatal;
    if (pending.size) throw Error('Agent returned with unfinished operations.');
    if (result !== undefined) output = snapshot(result);
    record({
      type: 'agent.completed',
      ...(output === undefined ? {} : { result: output }),
    });
  } catch (error) {
    status = timedOut ? 'timed_out' : signal.aborted ? 'cancelled' : 'failed';
    failure = serializeError(error);
    finishPending(error);
    record({ type: 'agent.failed', error: failure });
  } finally {
    closed = true;
    if (timer) clearTimeout(timer);
    if (external instanceof AbortSignal) external.removeEventListener('abort', cancel);
    if (!signal.aborted) controller.abort(Error('Execution has ended.'));
  }
  const summary = metrics(events, caps, performance.now() - start);
  const outputAvailable = status === 'completed' && output !== undefined;
  const execution = validateExecution({
    schemaVersion: 2,
    id,
    testId,
    trial,
    trialId,
    turnId,
    mode,
    status,
    startedAt,
    finishedAt: now(),
    events,
    inputAvailable,
    ...(inputAvailable ? { input } : {}),
    outputAvailable,
    ...(outputAvailable ? { output } : {}),
    ...(failure ? { error: failure } : {}),
    coverage: {
      tools: caps.tools,
      models: caps.models,
      output: outputAvailable ? 'complete' : 'unavailable',
      memory: caps.memory ?? 'unavailable',
      messages: caps.messages ?? 'unavailable',
      usage:
        summary.tokens !== null && summary.cost !== null
          ? 'complete'
          : summary.tokens !== null || summary.cost !== null
            ? 'partial'
            : 'unavailable',
    },
    metrics: summary,
    provenance: {
      ...meta,
      adapter: name,
      framework: manifest.version,
      capabilities: caps,
      source: mode,
      replayOf: null,
      redacted: false,
    },
  });
  if (failure) throw new ExecutionError('Agent ' + status + ': ' + failure.message, execution);
  return execution as CompletedExecution<I, O>;
}
