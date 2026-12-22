import { mutableCopy } from './plain-json.js';
import { snapshot, type Usage } from './records.js';
import { budgetSchema, MAX_TIMER_MS } from './internal.js';
import { z } from 'zod';
import type { BudgetEndpoint, startBudgetSession } from './run-budget-ipc.js';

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
  private forbidden = new Set<string>();
  private real = new Map<string, ToolHandler>();
  mock(name: string, value?: unknown) {
    const entry: Entry = { queue: [], delayMs: 0 };
    if (arguments.length > 1)
      entry.fallback =
        typeof value === 'function'
          ? { kind: 'dynamic', value: value as ToolHandler }
          : { kind: 'resolve', value };
    this.entries.set(name, entry);
    return new ToolMock(entry);
  }
  intercept(name: string, handler: ToolHandler) {
    this.real.set(name, handler);
  }
  forbid(name: string) {
    this.forbidden.add(name);
  }
  blockedReason(name: string, mode: 'mock' | 'live' = 'mock') {
    if (this.forbidden.has(name)) return new ForbiddenToolError(name);
    if (mode === 'mock' && !this.entries.has(name)) return Error('Unmocked tool "' + name + '" was blocked.');
    if (mode === 'live' && !this.real.has(name))
      return Error(
        'Unconfigured live tool "' + name + '" was blocked. ' +
          (this.entries.has(name) ? 'tools.mock applies only in mock mode. ' : '') +
          'Add tools.intercept(' + JSON.stringify(name) + ', handler).',
      );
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
import { responseSchema, type ModelResponse } from './records.js';
export interface ModelReply {
  result: ModelResponse;
  usage?: Usage;
}
export class ModelController {
  private queue: Array<() => MaybePromise<ModelReply>> = [];
  private provider?: (input: unknown, signal: AbortSignal) => MaybePromise<ModelReply>;
  connect(provider: NonNullable<ModelController['provider']>) {
    this.provider = provider;
    return this;
  }
  respond(result: unknown, usage: Usage = {}) {
    this.queue.push(() => ({
      result: responseSchema.parse(snapshot(result)),
      usage,
    }));
    return this;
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
    return action();
  }
}
export interface Budget {
  steps?: number;
  modelCalls?: number;
  cost?: number;
}
export class BudgetLedger {
  calls = 0;
  cost: number | null = 0;
  private awaitingCost = false;
  constructor(readonly limit: Budget = {}) {
    const parsed = budgetSchema.safeParse(limit);
    if (!parsed.success) throw Error('Invalid budget: ' + z.prettifyError(parsed.error));
  }
  attempt() {
    this.calls++;
    if (this.calls > (this.limit.modelCalls ?? Infinity) || this.calls > (this.limit.steps ?? Infinity))
      throw Error('Step or model call budget exhausted.');
    if (
      this.limit.cost !== undefined &&
      (this.awaitingCost || this.cost === null || this.cost >= this.limit.cost)
    )
      throw Error('Cost budget exhausted or usage unknown.');
  }
  dispatch() {
    this.awaitingCost = true;
  }
  charge(cost?: number) {
    this.awaitingCost = false;
    this.cost = cost === undefined || this.cost === null ? null : this.cost + cost;
    if (this.limit.cost !== undefined && (this.cost === null || this.cost > this.limit.cost))
      throw Error('Cost budget exceeded or usage unknown.');
  }
}
export interface Environment {
  tools: ToolController;
  model: ModelController;
  budgets?: BudgetLedger[];
  runBudget?: {
    endpoint: BudgetEndpoint;
    generation: string;
    enforcement?: 'hard' | 'soft';
    session?: Awaited<ReturnType<typeof startBudgetSession>>;
  };
}
export function createEnvironment(): Environment {
  return { tools: new ToolController(), model: new ModelController() };
}
