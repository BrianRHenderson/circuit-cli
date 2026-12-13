import { randomUUID } from 'node:crypto';

export type Coverage = 'complete' | 'partial' | 'unavailable';
export interface Capabilities {
  tools: Coverage;
  models: Coverage;
  usage?: Coverage;
  conversation?: boolean;
  cancellation?: boolean;
}
export type EventType = 'agent.started' | 'agent.completed' | 'agent.failed' | 'tool.requested' | 'tool.started' | 'tool.succeeded' | 'tool.failed' | 'tool.blocked' | 'model.requested' | 'model.responded' | 'model.failed';
export interface AgentEvent {
  readonly id: string; readonly runId: string; readonly sequence: number; readonly timestamp: string;
  readonly type: EventType; readonly operationId?: string; readonly name?: string;
  readonly input?: unknown; readonly result?: unknown; readonly error?: SerializedError;
}
export interface SerializedError { name: string; message: string; stack?: string }
export interface Execution<I = unknown, O = unknown> {
  readonly schemaVersion: 1; readonly id: string; readonly testId: string; readonly trial: number;
  readonly mode: 'mock' | 'live'; readonly input: I; readonly output?: O;
  readonly status: 'completed' | 'failed' | 'timed_out'; readonly events: readonly AgentEvent[];
  readonly coverage: { readonly output: Coverage; readonly tools: Coverage; readonly models: Coverage; readonly memory: Coverage; readonly usage: Coverage };
  readonly metrics: { readonly durationMs: number; readonly modelCalls: number | null; readonly tokens: number | null; readonly cost: number | null };
  readonly provenance: { readonly adapter: string; readonly framework: string; readonly gitCommit: string | null };
  readonly error?: SerializedError; readonly startedAt: string; readonly finishedAt: string;
}
export type MaybePromise<T> = T | Promise<T>;
export interface Adapter<I, O> {
  name: string; capabilities: Capabilities;
  execute(input: I, context: ExecutionContext): MaybePromise<O>;
}
export type Agent<I, O> = ((input: I) => MaybePromise<O>) | Adapter<I, O>;
export interface ExecutionContext {
  readonly signal: AbortSignal;
  readonly history: readonly Message[];
  callTool<T = unknown>(name: string, input: unknown): Promise<T>;
  callModel(): Promise<ModelResponse>;
}
export interface Message { role: 'user' | 'assistant'; content: unknown }
export type ModelResponse = { type: 'text'; text: string } | { type: 'tool_call'; name: string; input: unknown };

type MockAction = { kind: 'resolve'; value: unknown } | { kind: 'reject'; value: unknown } | { kind: 'dynamic'; value: (input: unknown) => unknown };
interface MockEntry { queue: MockAction[]; fallback?: MockAction; delayMs: number; forbidden: boolean }
export class ToolController {
  private entries = new Map<string, MockEntry>();
  mock(name: string, value?: unknown): ToolMock {
    const entry: MockEntry = { queue: [], delayMs: 0, forbidden: false };
    if (arguments.length > 1) entry.fallback = typeof value === 'function' ? { kind: 'dynamic', value: value as (input: unknown) => unknown } : { kind: 'resolve', value };
    this.entries.set(name, entry);
    return new ToolMock(entry);
  }
  forbid(name: string): void { this.entries.set(name, { queue: [], delayMs: 0, forbidden: true }); }
  async invoke(name: string, input: unknown, signal: AbortSignal): Promise<unknown> {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`Unmocked tool "${name}" was blocked. Configure tools.mock() first.`);
    if (entry.forbidden) throw new ForbiddenToolError(name);
    if (entry.delayMs) await delay(entry.delayMs, signal);
    const action = entry.queue.shift() ?? entry.fallback;
    if (!action) throw new Error(`No scripted response remains for tool "${name}".`);
    if (action.kind === 'reject') throw action.value;
    return action.kind === 'dynamic' ? await action.value(input) : action.value;
  }
  blockedReason(name: string): Error | undefined {
    const entry = this.entries.get(name);
    if (!entry) return new Error(`Unmocked tool "${name}" was blocked. Configure tools.mock() first.`);
    return entry.forbidden ? new ForbiddenToolError(name) : undefined;
  }
}
export class ToolMock {
  constructor(private entry: MockEntry) {}
  resolve(value: unknown): this { this.entry.fallback = { kind: 'resolve', value }; return this; }
  reject(error: unknown): this { this.entry.fallback = { kind: 'reject', value: error }; return this; }
  resolveOnce(value: unknown): this { this.entry.queue.push({ kind: 'resolve', value }); return this; }
  rejectOnce(error: unknown): this { this.entry.queue.push({ kind: 'reject', value: error }); return this; }
  delay(ms: number): this { if (!Number.isFinite(ms) || ms < 0) throw new Error('Delay must be nonnegative'); this.entry.delayMs = ms; return this; }
}
export class ForbiddenToolError extends Error { constructor(name: string) { super(`Forbidden tool "${name}" was blocked before execution.`); this.name = 'ForbiddenToolError'; } }
export class ModelController {
  private queue: ModelResponse[] = [];
  respondWithText(text: string): this { this.queue.push({ type: 'text', text }); return this; }
  respondWithToolCall(name: string, input: unknown): this { this.queue.push({ type: 'tool_call', name, input }); return this; }
  next(): ModelResponse { const response = this.queue.shift(); if (!response) throw new Error('No scripted model response remains; live fallback is disabled.'); return response; }
}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
export function serializeError(value: unknown): SerializedError {
  return value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : { name: 'ThrownValue', message: String(value) };
}
function snapshot<T>(value: T): T {
  let copy: T;
  try { copy = structuredClone(value); } catch { throw new Error('Execution evidence must be structured-cloneable.'); }
  const seen = new WeakSet<object>();
  function freeze(v: unknown): void { if (!v || typeof v !== 'object' || seen.has(v)) return; seen.add(v); if (!Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype) throw new Error('Execution evidence supports only plain objects, arrays, and primitives.'); for (const child of Object.values(v)) freeze(child); Object.freeze(v); }
  freeze(copy); return copy;
}
export type CompletedExecution<I = unknown, O = unknown> = Execution<I, O> & { readonly status: 'completed'; readonly output: O };
export class ExecutionError extends Error {
  constructor(message: string, readonly execution: Execution) { super(message); this.name = 'ExecutionError'; }
}
export interface RunOptions<I> { input: I; timeout?: number; mode?: 'mock' | 'live'; history?: readonly Message[]; testId?: string; trial?: number }
export interface Environment { tools: ToolController; model: ModelController }
export function createEnvironment(): Environment { return { tools: new ToolController(), model: new ModelController() }; }
export async function runAgent<I, O>(agent: Agent<I, O>, options: RunOptions<I>, env: Environment = createEnvironment()): Promise<CompletedExecution<I, O>> {
  const adapter: Adapter<I, O> = typeof agent === 'function' ? { name: 'function', capabilities: { tools: 'unavailable', models: 'unavailable' }, execute: agent } : agent;
  const id = randomUUID(); const startedAt = new Date().toISOString(); const start = performance.now();
  const controller = new AbortController(); const events: AgentEvent[] = []; let finalized = false;
  const record = (event: Omit<AgentEvent, 'id' | 'runId' | 'sequence' | 'timestamp'>) => {
    if (!finalized) events.push({ ...snapshot(event), id: randomUUID(), runId: id, sequence: events.length + 1, timestamp: new Date().toISOString() });
  };
  record({ type: 'agent.started', input: options.input });
  const context: ExecutionContext = {
    signal: controller.signal, history: snapshot(options.history ?? []),
    async callTool<T>(name: string, input: unknown): Promise<T> {
      if (controller.signal.aborted) throw controller.signal.reason;
      const operationId = randomUUID(); record({ type: 'tool.requested', name, input, operationId });
      const blocked = env.tools.blockedReason(name);
      if (blocked) { record({ type: 'tool.blocked', name, operationId, error: serializeError(blocked) }); throw blocked; }
      record({ type: 'tool.started', name, operationId });
      try { const result = await env.tools.invoke(name, input, controller.signal); record({ type: 'tool.succeeded', name, result, operationId }); return result as T; }
      catch (error) { record({ type: 'tool.failed', name, operationId, error: serializeError(error) }); throw error; }
    },
    async callModel() {
      if (controller.signal.aborted) throw controller.signal.reason;
      const operationId = randomUUID(); record({ type: 'model.requested', operationId });
      try { const result = env.model.next(); record({ type: 'model.responded', operationId, result }); return result; }
      catch (error) { record({ type: 'model.failed', operationId, error: serializeError(error) }); throw error; }
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined; let status: Execution<I, O>['status'] = 'completed'; let output: O | undefined; let failure: unknown;
  try {
    const work = Promise.resolve().then(() => adapter.execute(options.input, context));
    if (options.timeout !== undefined) {
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new Error('Timeout must be a positive number of milliseconds.');
      output = await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => { const error = new Error(`Execution timed out after ${options.timeout}ms`); controller.abort(error); reject(error); }, options.timeout); })]);
    } else output = await work;
    record({ type: 'agent.completed', result: output });
  } catch (error) { failure = error; status = controller.signal.aborted ? 'timed_out' : 'failed'; record({ type: 'agent.failed', error: serializeError(error) }); }
  finally { if (timer) clearTimeout(timer); finalized = true; }
  const execution = snapshot<Execution<I, O>>({ schemaVersion: 1, id, testId: options.testId ?? 'unknown', trial: options.trial ?? 1, mode: options.mode ?? 'mock', input: options.input, ...(status === 'completed' ? { output } : {}), status, events,
    coverage: { output: status === 'completed' ? 'complete' : 'unavailable', tools: adapter.capabilities.tools, models: adapter.capabilities.models, memory: 'unavailable', usage: adapter.capabilities.usage ?? 'unavailable' },
    metrics: { durationMs: performance.now() - start, modelCalls: adapter.capabilities.models === 'complete' ? events.filter(e => e.type === 'model.requested').length : null, tokens: null, cost: null },
    provenance: { adapter: adapter.name, framework: '0.1.0', gitCommit: null }, ...(status !== 'completed' ? { error: serializeError(failure) } : {}), startedAt, finishedAt: new Date().toISOString() });
  if (status !== 'completed') throw new ExecutionError(`Agent ${status}: ${serializeError(failure).message}`, execution);
  return execution as CompletedExecution<I, O>;
}
export function defineAdapter<I, O>(adapter: Adapter<I, O>): Adapter<I, O> { return adapter; }
