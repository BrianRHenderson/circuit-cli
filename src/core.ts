import { manifest } from './package.js';
import { budgetRequest } from './run-budget-ipc.js';
import { admitCall, chargeAll } from './budget-ledger.js';
import { OutageDetector } from './outages.js';
import { mutableCopy } from './plain-json.js';
import { eventSchema, recordVersion } from './records.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BudgetError,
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
  errorMessage,
  EvidenceError,
  evidenceErrorOf,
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
  type StateEntry,
  type Usage,
} from './records.js';
import { liveCapabilityMessage, MAX_TIMER_MS, raceAbort, usageCoverage } from './internal.js';
import { markLive } from './unused-scripts.js';
import { readState, type StateReader } from './state.js';
export type { StateReader } from './state.js';
// Along with the exports below, the public names of `circuit-cli/core`. tests/exports.test.ts holds the list.
export {
  capabilitySchema,
  citedIn,
  EvidenceError,
  eventSchema,
  executionSchema,
  fingerprint,
  messageSchema,
  metadataSchema,
  metrics,
  responseSchema,
  stateEntrySchema,
  usageSchema,
  validateExecution,
  type AgentEvent,
  type Capabilities,
  type Cited,
  type CompletedExecution,
  type Coverage,
  type Execution,
  type Message,
  type Metadata,
  type ModelResponse,
  type Observation,
  type SerializedError,
  type StateEntry,
  type Usage,
} from './records.js';
export {
  BudgetError,
  BudgetLedger,
  createEnvironment,
  ForbiddenToolError,
  type Budget,
  type BudgetLabel,
  type Environment,
  type MaybePromise,
  type ModelController,
  type ModelReply,
  type ToolController,
  type ToolHandler,
  type ToolMock,
} from './controllers.js';
export { isTransportFailure } from './outages.js';
export { controlledTools } from './sdk/tools.js';

export interface Adapter<I, O> {
  name: string;
  capabilities: Capabilities;
  metadata?: Partial<Metadata>;
  /** Guaranteed upper bound for each model dispatch, in the run currency. */
  maxModelCallCost?: number;
  /**
   * Marks more of what `execute` throws as an outage, which is retried and isn't the agent's fault.
   * Circuit already recognizes network failures, and HTTP 429 and 5xx from model calls.
   * It must return `true` or `false`, and isn't asked about timeouts or Circuit's own faults.
   */
  isInfrastructure?(error: unknown): boolean;
  execute(input: I, context: ExecutionContext): MaybePromise<O>;
}
export type Agent<I, O> = ((input: I) => MaybePromise<O>) | Adapter<I, O>;
export interface ExecutionContext {
  readonly signal: AbortSignal;
  readonly history: readonly Message[];
  readonly mode: 'mock' | 'live';
  callTool<T = unknown>(name: string, input: unknown, parentId?: string): Promise<T>;
  callModel(
    input?: unknown,
    provider?: (signal: AbortSignal) => Promise<ModelReply>,
    onUsage?: (usage: Readonly<Usage>) => void,
  ): Promise<ModelResponse>;
  observe(
    event: Extract<Observation, { type: 'message' | 'memory.read' | 'memory.write' | 'output' }>,
  ): string;
  readonly lastModelEventId: string | undefined;
  /**
   * Fails the execution with `error` as a `harness` error, even if the agent catches what follows.
   * For adapters and wrappers that have to stop a call Circuit can't control.
   * Optional so existing hand-written contexts still type-check; `runAgent` always provides it.
   * Callers must also throw: this doesn't stop the call, and without it only the throw does.
   */
  fault?(error: Error): void;
  /**
   * Lowers coverage to `partial`, for a call that Circuit saw but couldn't record. Checks that need
   * a full record, such as a limit on model calls, are then inconclusive instead of passing.
   * Optional for the same reason as `fault`.
   */
  unrecorded?(kind: 'tools' | 'models'): void;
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
  /**
   * Reads the state the agent was meant to change, such as a database row, after the agent
   * finishes, whether it completed or failed (not after a timeout or cancellation, when the agent
   * may still be writing). Each key becomes a named `state` entry on the record, beside the trace,
   * so matchers and judges can check what really happened. Values must be plain JSON data. The
   * read gets its own `timeout` and the run's `signal`; `signal` aborts when either runs out.
   */
  state?: StateReader;
}
/**
 * Where an execution failure came from. `agent` means the agent's own code threw or timed out.
 * `infrastructure` means an outage: an `InfrastructureError`, a network failure,
 * an HTTP 429 or 5xx from a model call, or what the adapter's `isInfrastructure` accepts. `harness` means
 * Circuit or the run around the agent failed: invalid run options, cancellation from outside, or a
 * run budget the agent didn't own. `evidence` means strict JSON capture failed. `budget` means the run
 * reached its `budget` or `testBudget`.
 */
export type FailureOrigin = 'agent' | 'infrastructure' | 'harness' | 'evidence' | 'budget';
/** Origins known when the fault happens. The others are worked out from the error afterwards. */
type FaultOrigin = Exclude<FailureOrigin, 'agent' | 'infrastructure'>;
export class ExecutionError extends Error {
  constructor(
    message: string,
    readonly execution: Execution,
    readonly origin: FailureOrigin = 'agent',
    readonly evidenceError?: EvidenceError['diagnostic'],
  ) {
    super(message);
    this.name = 'ExecutionError';
  }
}
/**
 * The capabilities of an adapter whose every tool and model call goes through the context, which
 * Circuit can therefore mock and block. Spread it to add keys: `{ ...controlled, conversation: true }`.
 */
export const controlled = Object.freeze({
  tools: 'complete',
  models: 'complete',
  interceptTools: true,
  interceptModels: true,
} as const satisfies Capabilities);
/** An adapter as written: `capabilities` may be the `'controlled'` shorthand. */
export interface AdapterDefinition<I, O> extends Omit<Adapter<I, O>, 'capabilities'> {
  capabilities: Capabilities | 'controlled';
}
export function defineAdapter<I, O>(adapter: AdapterDefinition<I, O>): Adapter<I, O> {
  if (adapter.capabilities !== 'controlled') return adapter as Adapter<I, O>;
  return { ...adapter, capabilities: { ...controlled } };
}
export function functionAdapter<I, O>(execute: (input: I) => MaybePromise<O>): Adapter<I, O> {
  return {
    name: 'function',
    capabilities: { tools: 'unavailable', models: 'unavailable' },
    execute: (input) => execute(input),
  };
}
export interface ModelCallAdapter<I, O> extends Adapter<I, O> {
  /** Inject this model call as a provider for the lifetime of the current execution. */
  bind(context: ExecutionContext): (input: I) => Promise<O>;
}
type ModelCallOptions<I, O> = {
  name: string;
  /** What the model receives, recorded as the model input. Default: the run input. */
  prompt?: (input: I) => unknown;
  /** The live call. Returns the model's text, optionally with usage. */
  call?: (prompt: unknown, signal: AbortSignal) => MaybePromise<string | { text: string; usage?: Usage }>;
  /** Turn text and this response's normalized usage into the application result. */
  parse?: (text: string, metadata: { usage: Readonly<Usage> }) => MaybePromise<O>;
  metadata?: Partial<Metadata>;
};
/**
 * An adapter for code that makes one model call and no tool calls: a prompt goes in, the model's
 * text comes back, and `parse` turns it into the result. In mock mode the reply comes from
 * `model.respond…`; in live mode `call` sends the prompt to the real model. `parse` runs in both
 * modes, so put the app's own output validation there.
 */
export function defineModelCall<I, O = string>(options: ModelCallOptions<I, O>): ModelCallAdapter<I, O>;
// Preserve parsers like JSON.parse whose optional second argument has another type.
export function defineModelCall<I, O = string>(
  options: Omit<ModelCallOptions<I, O>, 'parse'> & { parse: (text: string) => MaybePromise<O> },
): ModelCallAdapter<I, O>;
export function defineModelCall<I, O = string>(options: ModelCallOptions<I, O>): ModelCallAdapter<I, O> {
  async function execute(input: I, context: ExecutionContext): Promise<O> {
    const prompt = options.prompt ? options.prompt(input) : input;
    const call = options.call;
    let usage: Readonly<Usage> = {};
    const response = await context.callModel(
      prompt,
      call &&
        (async (signal) => {
          const reply = await call(prompt, signal);
          return typeof reply === 'string'
            ? { result: { type: 'text' as const, text: reply } }
            : { result: { type: 'text' as const, text: reply.text }, ...(reply.usage ? { usage: reply.usage } : {}) };
        }),
      (value) => {
        usage = value;
      },
    );
    if (response.type !== 'text') throw Error('Model call "' + options.name + '" expected a text reply.');
    return (options.parse ? await options.parse(response.text, { usage }) : response.text) as O;
  }
  return {
    name: options.name,
    capabilities: { tools: 'unavailable', models: 'complete', live: !!options.call },
    ...(options.metadata ? { metadata: options.metadata } : {}),
    execute,
    bind: (context) => (input) => execute(input, context),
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
    failure: ReturnType<typeof serializeError> | undefined,
    evidenceError: EvidenceError['diagnostic'] | undefined,
    faultOrigin: FaultOrigin | undefined;
  let timer: NodeJS.Timeout | undefined,
    timedOut = false,
    external: AbortSignal | undefined;
  // The execution's first fault. Later faults never replace it (34-3). `origin` is set for harness
  // and evidence faults and for budget stops; others are classified like agent errors.
  // `afterAbort` marks a fault that arrived once a timeout or cancellation had already ended the run.
  let fatal: { error: Error; origin?: FaultOrigin; afterAbort: boolean } | undefined;
  // A limit passed by a failed call's cost. That call's own error comes first, so this waits.
  let overrun: unknown;
  let executing = false,
    returned = false,
    outage = false;
  const outages = new OutageDetector();
  let isInfrastructure: Adapter<I, O>['isInfrastructure'];
  let adapterMaximum: number | undefined;
  const pending = new Map<string, (error: unknown) => void>();
  const ledgers = [...(env.budgets ?? [])];
  const eventIds = new Set<string>();
  /** Records `error` as the execution's fault unless an earlier one is already recorded. */
  function latch(error: unknown, origin?: FaultOrigin) {
    fatal ??= { error: error as Error, origin, afterAbort: signal.aborted };
  }
  /** A budget stop ends the execution even if the agent catches it. */
  function budgetStop(error: unknown): never {
    if (error instanceof BudgetError) latch(error, 'budget');
    throw error;
  }
  /** Records a run-budget or coordinator failure: fatal to the execution, and not the agent's fault. */
  function harnessFatal(error: unknown) {
    latch(error, 'harness');
  }
  /** Mandatory capture failed: the execution can't succeed even if the agent catches the error (34-2). */
  function captureFailed(error: unknown) {
    if (evidenceErrorOf(error)) latch(error, 'evidence');
  }
  /** Runs `fn`; a failure becomes the execution's fatal harness error before it propagates. */
  async function latchFatal<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      harnessFatal(error);
      throw error;
    }
  }
  /** Runs one model call. What it throws came from the provider, so its HTTP status can be trusted. */
  async function callProvider(call: () => MaybePromise<ModelReply>) {
    try {
      return await call();
    } catch (error) {
      outages.modelCallFailed(error);
      throw error;
    }
  }
  function markPartial(key: 'tools' | 'models' | 'memory' | 'messages') {
    if (!caps[key] || caps[key] === 'unavailable') caps = { ...caps, [key]: 'partial' };
  }
  const now = () =>
    new Date(Math.max(Date.now(), Date.parse(events.at(-1)?.timestamp ?? startedAt))).toISOString();
  function record(event: Observation, parentId: string | null = started) {
    if (closed) throw Error('Execution has ended.');
    const eventId = randomUUID();
    try {
      if (parentId && !eventIds.has(parentId)) throw Error('Unknown event parent');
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
      eventIds.add(eventId);
      return eventId;
    } catch (error) {
      const failure = error instanceof EvidenceError ? error : Error(serializeError(error).message);
      latch(failure, failure instanceof EvidenceError ? 'evidence' : undefined);
      throw failure;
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
    fault: harnessFatal,
    unrecorded(kind) {
      caps = { ...caps, [kind]: 'partial' };
    },
    observe(event) {
      signal.throwIfAborted();
      if (event.type === 'message') {
        messageSchema.parse(event.message);
        markPartial('messages');
      } else if (event.type === 'memory.read' || event.type === 'memory.write') {
        z.string().trim().min(1).parse(event.name);
        markPartial('memory');
      } else if (event.type !== 'output') throw Error('Unsupported event type');
      return record(event);
    },
    async callTool<T>(toolName: string, args: unknown, parentId?: string) {
      signal.throwIfAborted();
      markPartial('tools');
      const name = z.string().trim().min(1).parse(toolName),
        operationId = randomUUID();
      const request = record({ type: 'tool.requested', operationId, name, input: args }, parentId);
      const blocked = env.tools.refuse(name, mode);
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
        let result: unknown;
        try {
          result = await env.tools.invoke(name, args, signal, mode);
        } catch (error) {
          captureFailed(error);
          throw error;
        }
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
    async callModel(prompt = null, provider, onUsage) {
      signal.throwIfAborted();
      markPartial('models');
      const operationId = randomUUID(),
        request = record({
          type: 'model.requested',
          operationId,
          input: prompt,
        });
      // Run-budget dispatch can precede the actual provider invocation.
      let invoked = false;
      const failed = (error: unknown) =>
        record(
          { type: 'model.failed', operationId, error: serializeError(error), ...(!invoked && { dispatched: false as const }) },
          request,
        );
      pending.set(operationId, failed);
      const runBudget = env.runBudget;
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
        settled = false,
        charged = false,
        reportedCost: number | undefined,
        endCall = () => {};
      try {
        endCall = await admitCall(ledgers, signal, adapterMaximum).catch(budgetStop);
        // A provider that ignores the signal must not hold up the test's next execution.
        signal.addEventListener('abort', endCall, { once: true });
        signal.throwIfAborted();
        if (runBudget) {
          const { endpoint, generation } = runBudget;
          await latchFatal(() =>
            budgetRequest(endpoint, {
              action: 'reserve',
              generation,
              id: budgetId,
              category: 'agent',
              maximum: adapterMaximum,
            }),
          );
          if (signal.aborted) {
            await budgetRequest(endpoint, {
              action: 'cancel',
              generation,
              id: budgetId,
            });
            signal.throwIfAborted();
          }
          await latchFatal(() => budgetRequest(endpoint, { action: 'dispatch', generation, id: budgetId }));
          dispatched = true;
        }
        try {
          runBudget?.session?.assertActive();
        } catch (error) {
          harnessFatal(error);
          throw error;
        }
        signal.throwIfAborted();
        invoked = true;
        let result: ModelResponse, usage: Usage;
        try {
          const reply = await callProvider(() =>
            mode === 'live' && provider ? provider(signal) : env.model.invoke(prompt, signal, mode),
          );
          usage = usageSchema.parse(snapshot(reply.usage ?? {}));
          reportedCost = usage.cost;
          signal.throwIfAborted();
          result = responseSchema.parse(snapshot(reply.result));
        } catch (error) {
          captureFailed(error);
          throw error;
        }
        if (runBudget) {
          await latchFatal(() =>
            budgetRequest(runBudget.endpoint, {
              action: 'settle',
              generation: runBudget.generation,
              id: budgetId,
              cost: runBudget.enforcement !== 'soft' && usage.source === 'estimate' ? undefined : usage.cost,
            }),
          );
          settled = true;
        }
        lastModel = record({ type: 'model.responded', operationId, result, usage }, request);
        responded = true;
        charged = true;
        try {
          chargeAll(ledgers, usage.cost);
        } catch (error) {
          budgetStop(error);
        }
        onUsage?.(Object.freeze(usage));
        return result;
      } catch (error) {
        if (dispatched && !settled && runBudget) {
          try {
            await budgetRequest(runBudget.endpoint, {
              action: 'settle',
              generation: runBudget.generation,
              id: budgetId,
            });
          } catch (failure) {
            harnessFatal(failure);
          }
        }
        // A failed call costs what it reported, or nothing. Its own error matters more than a limit.
        if (!charged && reportedCost !== undefined)
          try {
            chargeAll(ledgers, reportedCost);
          } catch (stop) {
            overrun ??= stop;
          }
        if (!closed && !responded) failed(error);
        throw error;
      } finally {
        endCall();
        signal.removeEventListener('abort', endCall);
        pending.delete(operationId);
      }
    },
  };
  try {
    const adapter = typeof agent === 'function' ? functionAdapter(agent) : agent;
    name = z.string().trim().min(1).parse(adapter.name);
    adapterMaximum = adapter.maxModelCallCost;
    isInfrastructure = adapter.isInfrastructure?.bind(adapter);
    const identifier = z.string().trim().min(1);
    testId = identifier.parse(options.testId ?? name);
    trialId = identifier.parse(options.trialId ?? trialId);
    trial = z
      .int()
      .positive()
      .parse(options.trial ?? 1);
    turnId = identifier.nullable().parse(options.turnId ?? null);
    mode = z.enum(['mock', 'live']).parse(options.mode ?? 'mock');
    if (mode === 'live') markLive(env);
    meta = metadataSchema.parse(
      snapshot({
        ...unknownMetadata,
        ...adapter.metadata,
        ...options.metadata,
      }),
    );
    input = snapshot(options.input);
    inputAvailable = true;
    started = record({ type: 'agent.started', input });
    history = snapshot(z.array(messageSchema).parse(snapshot(options.history ?? [])));
    if (
      options.timeout !== undefined &&
      (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > MAX_TIMER_MS)
    )
      throw Error('Timeout must be a positive number of milliseconds no greater than ' + MAX_TIMER_MS + '.');
    if (options.budget) ledgers.push(new BudgetLedger(options.budget));
    const declared = capabilitySchema.parse(snapshot(adapter.capabilities));
    if (mode === 'live' && !declared.live) throw Error(liveCapabilityMessage(agent));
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
    executing = true;
    // A copy the agent may change: the recorded input stays frozen, and later trials get their own.
    const own = mutableCopy(input) as I;
    const work = Promise.resolve().then(() => adapter.execute(own, context));
    const result = await raceAbort(work, signal);
    returned = true;
    signal.throwIfAborted();
    if (overrun) latch(overrun, 'budget');
    if (fatal) throw fatal.error;
    if (pending.size) throw Error('Agent returned with unfinished operations.');
    if (result !== undefined)
      try {
        output = snapshot(result);
      } catch (error) {
        latch(error, 'evidence');
        throw error;
      }
    record({
      type: 'agent.completed',
      ...(output === undefined ? {} : { result: output }),
    });
  } catch (thrown) {
    // The first established terminal condition wins (34-5): a fault recorded before a timeout or
    // cancellation stays primary, and one recorded after it never replaces it.
    const primary = fatal && !fatal.afterAbort ? fatal : undefined;
    const error = primary ? primary.error : thrown;
    const ended = timedOut ? 'timed_out' : signal.aborted ? 'cancelled' : 'failed';
    status = primary ? 'failed' : ended;
    failure = serializeError(error);
    if (primary && ended !== 'failed')
      failure = { ...failure, message: failure.message + ' (the execution then ' + (timedOut ? 'timed out' : 'was cancelled') + ')' };
    faultOrigin = primary?.origin;
    evidenceError = evidenceErrorOf(error)?.diagnostic;
    // Timeouts, cancellation and Circuit's own faults already have an origin, so the rule skips them.
    const agentThrew = executing && !returned && ended === 'failed' && !fatal && !evidenceError;
    const verdict = outages.judge(error, agentThrew ? isInfrastructure : undefined);
    outage = verdict.outage;
    if (verdict.broken)
      failure = { ...failure, message: failure.message + '; isInfrastructure also failed: ' + errorMessage(verdict.broken.error) };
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
  const finishedAt = now();
  let state: StateEntry[] | undefined;
  let stateFailure: string | undefined;
  // Only an agent that started and then settled has state worth reading. After a timeout or
  // cancellation the adapter may still be writing, so a read then could catch a half-done change.
  if (executing && status !== 'timed_out' && status !== 'cancelled' && options.state)
    try {
      state = await readState(options.state, { finishedAt, timeout: options.timeout, signal: external });
    } catch (error) {
      stateFailure = errorMessage(error);
    }
  const execution = validateExecution({
    schemaVersion: recordVersion(state),
    id,
    testId,
    trial,
    trialId,
    turnId,
    mode,
    status,
    startedAt,
    finishedAt,
    events,
    ...(state ? { state } : {}),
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
      usage: usageCoverage(summary),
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
  // The agent's own failure explains the run better than a state read that failed after it.
  if (stateFailure && !failure)
    throw new ExecutionError('Reading state after the run failed: ' + stateFailure, execution, 'harness');
  if (failure) {
    // Invalid caller data (input, metadata, history, options) fails before the agent runs: a harness
    // error, even when the diagnostic is an evidence one (34-4). Capture failures while the agent runs
    // are evidence errors.
    const origin: FailureOrigin = !executing
      ? 'harness'
      : faultOrigin ?? (evidenceError ? 'evidence' : status === 'cancelled' ? 'harness' : outage ? 'infrastructure' : 'agent');
    const prefix =
      origin === 'evidence' ? 'Evidence error: ' : !executing && evidenceError ? 'Invalid run options: ' : 'Agent ' + status + ': ';
    throw new ExecutionError(
      prefix + failure.message + (stateFailure ? '; reading state also failed: ' + stateFailure : ''),
      execution,
      origin,
      evidenceError,
    );
  }
  return execution as CompletedExecution<I, O>;
}
