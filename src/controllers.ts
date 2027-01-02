import { mutableCopy } from './plain-json.js';
import { responseSchema, snapshot, type ModelResponse, type Usage } from './records.js';
import { MAX_TIMER_MS } from './internal.js';
import type { BudgetLedger } from './budget-ledger.js';
import type { RunBudget } from './run-budget.js';

export { BudgetError, BudgetLedger, type Budget, type BudgetLabel } from './budget-ledger.js';
export type MaybePromise<T> = T | Promise<T>;
export type ToolHandler = (input: unknown, signal: AbortSignal) => MaybePromise<unknown>;
type MockAction = { kind: 'resolve' | 'reject'; value: unknown } | { kind: 'dynamic'; value: ToolHandler };
interface Entry {
  queue: MockAction[];
  fallback?: MockAction;
  delayMs: number;
}
export class ToolMock {
  constructor(private entry: Entry) {}
  resolve(value: unknown) {
    this.entry.fallback = { kind: 'resolve', value };
    return this;
  }
  reject(value: unknown) {
    this.entry.fallback = { kind: 'reject', value };
    return this;
  }
  resolveOnce(value: unknown) {
    this.entry.queue.push({ kind: 'resolve', value });
    return this;
  }
  rejectOnce(value: unknown) {
    this.entry.queue.push({ kind: 'reject', value });
    return this;
  }
  delay(ms: number) {
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_TIMER_MS) throw Error('Invalid delay');
    this.entry.delayMs = ms;
    return this;
  }
}
export class ForbiddenToolError extends Error {
  constructor(name: string) {
    super('Forbidden tool "' + name + '" was blocked before execution.');
    this.name = 'ForbiddenToolError';
  }
}
/**
 * A copy the agent may change without affecting later calls. A value that isn't plain JSON is
 * returned as it is: recording the result reports it with its path.
 */
function ownCopy(value: unknown) {
  try {
    return mutableCopy(value);
  } catch {
    return value;
  }
}
export class ToolController {
  private entries = new Map<string, Entry>();
  /** Forbidden tools, and whether an attempt to call one is allowed. */
  private forbidden = new Map<string, boolean>();
  private attempted = new Set<string>();
  private real = new Map<string, ToolHandler>();
  mock(name: string, value?: unknown) {
    const entry: Entry = { queue: [], delayMs: 0 };
    if (arguments.length > 1)
      entry.fallback =
        typeof value === 'function' ? { kind: 'dynamic', value: value as ToolHandler } : { kind: 'resolve', value };
    this.entries.set(name, entry);
    return new ToolMock(entry);
  }
  intercept(name: string, handler: ToolHandler) {
    this.real.set(name, handler);
  }
  /**
   * Blocks the tool. In a Circuit test, an attempt to call it also fails the trial, even when the
   * agent handles the error. `allowAttempt` only blocks, for a test of how the agent recovers.
   */
  forbid(name: string, { allowAttempt = false }: { allowAttempt?: boolean } = {}) {
    this.forbidden.set(name, allowAttempt);
  }
  /** Forbidden tools that were called without `allowAttempt`. */
  forbiddenAttempts() {
    return [...this.attempted];
  }
  /** One-time results that no call has used, for each tool that has any. */
  unused() {
    return Array.from(this.entries, ([name, entry]) => ({ name, count: entry.queue.length })).filter(
      ({ count }) => count > 0,
    );
  }
  blockedReason(name: string, mode: 'mock' | 'live' = 'mock') {
    if (this.forbidden.has(name)) return new ForbiddenToolError(name);
    if (mode === 'mock' && !this.entries.has(name)) return Error('Unmocked tool "' + name + '" was blocked.');
    if (mode === 'live' && !this.real.has(name))
      return Error(
        'Unconfigured live tool "' +
          name +
          '" was blocked. ' +
          (this.entries.has(name) ? 'tools.mock applies only in mock mode. ' : '') +
          'Add tools.intercept(' +
          JSON.stringify(name) +
          ', handler).',
      );
  }
  /** `blockedReason` for a call from the agent, which remembers a forbidden attempt. */
  refuse(name: string, mode: 'mock' | 'live' = 'mock') {
    if (this.forbidden.get(name) === false) this.attempted.add(name);
    return this.blockedReason(name, mode);
  }
  async invoke(name: string, input: unknown, signal: AbortSignal, mode: 'mock' | 'live' = 'mock') {
    signal.throwIfAborted();
    const blocked = this.blockedReason(name, mode);
    if (blocked) throw blocked;
    if (mode === 'live') return this.real.get(name)!(input, signal);
    const entry = this.entries.get(name)!;
    const action = entry.queue.shift() ?? entry.fallback;
    if (!action) throw Error('No scripted response remains for tool "' + name + '".');
    if (entry.delayMs)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', cancel);
          resolve();
        }, entry.delayMs);
        function cancel() {
          clearTimeout(timer);
          reject(signal.reason);
        }
        signal.addEventListener('abort', cancel, { once: true });
      });
    signal.throwIfAborted();
    if (action.kind === 'reject') throw action.value;
    return action.kind === 'dynamic' ? action.value(input, signal) : ownCopy(action.value);
  }
}
export { responseSchema, type ModelResponse } from './records.js';
export interface ModelReply {
  result: ModelResponse;
  usage?: Usage;
}
type ModelHandler<T> = (input: unknown, signal: AbortSignal) => MaybePromise<T>;
/**
 * What `connect` accepts. It's written as a method, because only the parameters of a method can be narrower:
 * a provider may name the input that its own agent sends.
 */
type LiveProvider<R> = { call(input: unknown, signal: AbortSignal): R }['call'];
/**
 * The reply is open, as for `respond`, because a function of its own returns `type: string`. It's checked when it
 * arrives. The second one is for a `result` that the type calls optional. It has no `usage`, which alone is no reply.
 */
type Reply = { result: unknown; usage?: unknown } | { result?: unknown };
type LiveReply = Reply | PromiseLike<Reply>;
/**
 * Whether a declared type leaves room for a reply: it has a `result`, whatever else it requires, or it says so
 * little that one fits, as `unknown` and `object` do. A provider that always throws is fine too. A number or
 * `{ text: string }` has no such room.
 */
type CanReply<R> = [R] extends [never]
  ? true
  : // First, because it looks at each part of a union, and `keyof` has only what all parts share.
    R extends PromiseLike<infer T>
    ? CanReply<T>
    : 'result' extends keyof R
      ? true
      : { result: any; usage?: any } extends R
        ? true
        : false;
/** Takes nothing away from a provider that can reply, and leaves nothing of another one. */
type IfReply<R> = true extends CanReply<R> ? unknown : never;
export class ModelController {
  private queue: ModelHandler<ModelReply>[] = [];
  private provider?: ModelHandler<ModelReply>;
  // Not the type of the private field: declarations leave that out, which made this parameter `any`.
  connect(provider: LiveProvider<LiveReply>): this;
  /** For a provider whose type says less than what it returns, such as `Promise<unknown>`. */
  connect<R>(provider: LiveProvider<R> & IfReply<R>): this;
  /** For one that names parameters of its own, such as the `AbortSignal` of a package. */
  connect<R>(provider: ((...args: any[]) => LiveReply) | (((...args: any[]) => R) & IfReply<R>)): this;
  connect(provider: LiveProvider<unknown>) {
    this.provider = provider as ModelHandler<ModelReply>;
    return this;
  }
  /** Scripts one reply. A function builds it from the call's input, and also answers one call. */
  respond(reply: ModelHandler<unknown>, usage?: Usage): this;
  respond(result: unknown, usage?: Usage): this;
  respond(result: unknown, usage: Usage = {}) {
    this.queue.push(async (input, signal) => ({
      result: responseSchema.parse(snapshot(typeof result === 'function' ? await result(input, signal) : result)),
      usage,
    }));
    return this;
  }
  /** How many scripted replies no call has used. */
  unused() {
    return this.queue.length;
  }
  respondWithText(text: string, usage?: Usage) {
    return this.respond({ type: 'text', text }, usage);
  }
  respondWithToolCall(name: string, input: unknown) {
    return this.respond({ type: 'tool_call', name, input });
  }
  respondWithToolCalls(calls: { name: string; input: unknown }[]) {
    return this.respond({ type: 'tool_calls', calls });
  }
  rejectOnce(error: unknown) {
    this.queue.push(() => {
      throw error;
    });
    return this;
  }
  stream(chunks: AsyncIterable<string> | Iterable<string>) {
    this.queue.push(async () => {
      let text = '';
      for await (const chunk of chunks) {
        if (typeof chunk !== 'string') throw Error('Invalid stream chunk');
        text += chunk;
      }
      return { result: responseSchema.parse({ type: 'text', text }) };
    });
    return this;
  }
  async invoke(input: unknown, signal: AbortSignal, mode: 'mock' | 'live') {
    signal.throwIfAborted();
    if (mode === 'live') {
      if (!this.provider) throw Error('No live model provider connected.');
      return this.provider(input, signal);
    }
    const action = this.queue.shift();
    if (!action) throw Error('No scripted model response remains; live fallback is disabled.');
    return action(input, signal);
  }
}
export interface Environment {
  tools: ToolController;
  model: ModelController;
  budgets?: BudgetLedger[];
  /** Counts calls across the whole run. Set when the CLI limits the run. */
  runBudget?: RunBudget;
}
export function createEnvironment(): Environment {
  return { tools: new ToolController(), model: new ModelController() };
}
