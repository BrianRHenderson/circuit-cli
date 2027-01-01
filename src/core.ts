import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BudgetLedger,
  createEnvironment,
  type Budget,
  type Environment,
  type MaybePromise,
  type ModelReply,
} from './controllers.js';
import type { CallScope } from './execution/calls.js';
import { explainFailure, type Failure } from './execution/failure.js';
import { Faults, type FailureOrigin } from './execution/faults.js';
import { LiveCalls } from './execution/live-calls.js';
import { ModelCalls } from './execution/model-calls.js';
import { buildExecution } from './execution/record.js';
import { EventRecorder } from './execution/recorder.js';
import { callTool } from './execution/tool-call.js';
import { liveCapabilityMessage, MAX_TIMER_MS, raceAbort } from './internal.js';
import { passMismatch } from './mismatch.js';
import { OutageDetector } from './outages.js';
import { mutableCopy } from './plain-json.js';
import {
  capabilitySchema,
  errorMessage,
  metadataSchema,
  messageSchema,
  snapshot,
  unknownMetadata,
  type Capabilities,
  type CompletedExecution,
  type EvidenceError,
  type Execution,
  type Message,
  type Metadata,
  type ModelResponse,
  type Observation,
  type StateEntry,
  type Usage,
} from './records.js';
import { readState, type StateReader } from './state.js';
import { markLive } from './unused-scripts.js';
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
  /**
   * The highest cost of one model call, in the run currency. Under a cost limit, calls whose maximums fit
   * can overlap, and a `runBudget` counts it for a call that reports no cost.
   */
  maxModelCallCost?: number;
  /**
   * Says whether what `execute` threw is an outage, which is retried and isn't the agent's fault.
   * `true` is an outage and `false` is the agent's failure. `undefined` leaves the default: network
   * failures, and HTTP 429 and 5xx from model calls, are outages. It isn't asked about timeouts or
   * Circuit's own faults.
   */
  isInfrastructure?(error: unknown): boolean | undefined;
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
  observe(event: Extract<Observation, { type: 'message' | 'memory.read' | 'memory.write' | 'output' }>): string;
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
export type { FailureOrigin } from './execution/faults.js';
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
  /** As on an adapter. A bound call uses the rule of the adapter that runs it. */
  isInfrastructure?: Adapter<I, O>['isInfrastructure'];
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
    ...(options.isInfrastructure ? { isInfrastructure: options.isInfrastructure } : {}),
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
    { signal } = controller;
  const faults = new Faults(signal),
    outages = new OutageDetector(),
    recorder = new EventRecorder(id, startedAt, faults);
  const scope: CallScope = { env, signal, recorder, faults, mode: 'mock' };
  const live = new LiveCalls(id, env);
  const models = new ModelCalls(scope, outages, live);
  // Defaults for the record of an execution that fails before its options are read.
  const identity = { testId: 'standalone', trialId: randomUUID() as string, trial: 1, turnId: null as string | null };
  let adapterName = 'invalid',
    capabilities: Capabilities = { tools: 'unavailable', models: 'unavailable' },
    metadata = unknownMetadata,
    history: readonly Message[] = [],
    isInfrastructure: Adapter<I, O>['isInfrastructure'];
  let input: { value: I } | undefined, output: O | undefined, failure: Failure | undefined;
  let phase: 'ready' | 'executing' | 'returned' = 'ready',
    timer: NodeJS.Timeout | undefined,
    timedOut = false,
    external: AbortSignal | undefined;
  /** An adapter that reports something it didn't declare has at least partial coverage of it. */
  function markPartial(key: 'tools' | 'models' | 'memory' | 'messages') {
    if (!capabilities[key] || capabilities[key] === 'unavailable') capabilities = { ...capabilities, [key]: 'partial' };
  }
  /** Ends the execution. The calls that wait for a reply fail then, so what they did is settled first. */
  function abort(reason: unknown) {
    live.settle();
    controller.abort(reason);
  }
  const cancel = () => abort(external?.reason);
  const context: ExecutionContext = {
    signal,
    get history() {
      return history;
    },
    get mode() {
      return scope.mode;
    },
    get lastModelEventId() {
      return models.lastEventId;
    },
    fault: (error) => faults.add(error, 'harness'),
    unrecorded(kind) {
      capabilities = { ...capabilities, [kind]: 'partial' };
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
      return recorder.record(event);
    },
    async callTool<T>(name: string, args: unknown, parentId?: string) {
      signal.throwIfAborted();
      markPartial('tools');
      return (await callTool(scope, name, args, parentId)) as T;
    },
    async callModel(prompt = null, provider, onUsage) {
      signal.throwIfAborted();
      markPartial('models');
      return models.call(prompt, provider, onUsage);
    },
  };
  try {
    const adapter = typeof agent === 'function' ? functionAdapter(agent) : agent;
    const identifier = z.string().trim().min(1);
    adapterName = identifier.parse(adapter.name);
    models.maximumCost = adapter.maxModelCallCost;
    isInfrastructure = adapter.isInfrastructure?.bind(adapter);
    identity.testId = identifier.parse(options.testId ?? adapterName);
    identity.trialId = identifier.parse(options.trialId ?? identity.trialId);
    identity.trial = z
      .int()
      .positive()
      .parse(options.trial ?? 1);
    identity.turnId = recorder.turnId = identifier.nullable().parse(options.turnId ?? null);
    scope.mode = z.enum(['mock', 'live']).parse(options.mode ?? 'mock');
    if (scope.mode === 'live') markLive(env);
    metadata = metadataSchema.parse(
      snapshot({
        ...unknownMetadata,
        ...adapter.metadata,
        ...options.metadata,
      }),
    );
    input = { value: snapshot(options.input) };
    recorder.root = recorder.record({ type: 'agent.started', input: input.value });
    history = snapshot(z.array(messageSchema).parse(snapshot(options.history ?? [])));
    if (
      options.timeout !== undefined &&
      (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > MAX_TIMER_MS)
    )
      throw Error('Timeout must be a positive number of milliseconds no greater than ' + MAX_TIMER_MS + '.');
    if (options.budget) models.ledgers.push(new BudgetLedger(options.budget));
    const declared = capabilitySchema.parse(snapshot(adapter.capabilities));
    if (scope.mode === 'live' && !declared.live) throw Error(liveCapabilityMessage(agent));
    if (typeof adapter.execute !== 'function') throw Error('Adapter requires execute().');
    external = options.signal;
    external?.addEventListener('abort', cancel, { once: true });
    if (external?.aborted) cancel();
    signal.throwIfAborted();
    if (options.timeout !== undefined)
      timer = setTimeout(() => {
        timedOut = true;
        abort(Error('Execution timed out after ' + options.timeout + 'ms'));
      }, options.timeout);
    capabilities = declared;
    phase = 'executing';
    // A copy the agent may change: the recorded input stays frozen, and later trials get their own.
    const own = mutableCopy(input.value) as I;
    const work = Promise.resolve().then(() => adapter.execute(own, context));
    const result = await raceAbort(work, signal);
    phase = 'returned';
    signal.throwIfAborted();
    if (models.overrun) faults.add(models.overrun, 'budget');
    if (faults.first) throw faults.first.error;
    if (recorder.unfinished) throw Error('Agent returned with unfinished operations.');
    if (result !== undefined)
      try {
        output = snapshot(result);
      } catch (error) {
        faults.add(error, 'evidence');
        throw error;
      }
    recorder.record({
      type: 'agent.completed',
      ...(output === undefined ? {} : { result: output }),
    });
  } catch (thrown) {
    failure = explainFailure(thrown, { faults, phase, timedOut, aborted: signal.aborted, outages, isInfrastructure });
    recorder.endUnfinished(failure.cause);
    recorder.record({ type: 'agent.failed', error: failure.error });
  } finally {
    recorder.close();
    if (timer) clearTimeout(timer);
    if (external instanceof AbortSignal) external.removeEventListener('abort', cancel);
    if (!signal.aborted) abort(Error('Execution has ended.'));
  }
  const durationMs = performance.now() - start;
  const finishedAt = recorder.now();
  const status = failure?.status ?? 'completed';
  let state: StateEntry[] | undefined;
  let stateFailure: string | undefined;
  // Only an agent that started and then settled has state worth reading. After a timeout or
  // cancellation the adapter may still be writing, so a read then could catch a half-done change.
  if (phase !== 'ready' && status !== 'timed_out' && status !== 'cancelled' && options.state)
    try {
      state = await readState(options.state, { finishedAt, timeout: options.timeout, signal: external });
    } catch (error) {
      stateFailure = errorMessage(error);
    }
  const execution = buildExecution({
    id,
    ...identity,
    mode: scope.mode,
    status,
    startedAt,
    finishedAt,
    durationMs,
    events: recorder.events,
    state,
    input,
    output,
    error: failure?.error,
    adapter: adapterName,
    capabilities,
    metadata,
  });
  // The agent's own failure explains the run better than a state read that failed after it.
  if (failure) {
    const error = new ExecutionError(
      failure.prefix + failure.error.message + (stateFailure ? '; reading state also failed: ' + stateFailure : ''),
      execution,
      failure.origin,
      failure.evidenceError,
    );
    // A script or a mock can check what the agent sent.
    passMismatch(failure.cause, error);
    live.explain(error, failure.cause, failure.status === 'timed_out');
    throw error;
  }
  if (stateFailure)
    throw new ExecutionError('Reading state after the run failed: ' + stateFailure, execution, 'harness');
  return execution as CompletedExecution<I, O>;
}
