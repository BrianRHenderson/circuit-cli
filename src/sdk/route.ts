// Shared plumbing for wrapping a provider SDK client: swap one method deep in the client for a
// replacement, and send a model call through the execution context in both modes.
import type { ExecutionContext, ModelResponse, Usage } from '../core.js';

/** Token prices used to estimate cost from the provider's token counts. */
export interface Pricing {
  perMillionInput: number;
  perMillionOutput: number;
  /** Where the prices come from, recorded with each estimate. */
  reference: string;
}

/**
 * A view of `root` where the method at `path` (such as `['chat', 'completions', 'create']`) is
 * `replacement`. Everything else, including the original client, is untouched.
 */
export function replaceMethod<T extends object>(root: T, path: readonly string[], replacement: Function): T {
  const [head, ...rest] = path;
  return new Proxy(root, {
    get(target, key, receiver) {
      if (key !== head) return Reflect.get(target, key, receiver);
      if (!rest.length) return replacement;
      const child = Reflect.get(target, key, receiver);
      if (!child || typeof child !== 'object') throw Error('The client has no ' + path.join('.'));
      return replaceMethod(child as object, rest, replacement);
    },
  });
}

/** Calls the method at `path` on the real client, with `this` set to its owner. */
export function callOriginal(root: object, path: readonly string[], ...args: unknown[]): Promise<unknown> {
  let owner: any = root;
  for (const key of path.slice(0, -1)) owner = owner[key];
  return owner[path.at(-1)!](...args);
}

/** Circuit's signal, plus the caller's own request signal if it passed one. */
export function withSignal<T extends { signal?: AbortSignal }>(options: T | undefined, signal: AbortSignal) {
  const own = options?.signal;
  return { ...options, signal: own ? AbortSignal.any([own, signal]) : signal };
}

/** A reply with no tool calls must have text. Says why there was none, for a clear failure. */
export function requireText(text: string, refusal?: string | null): string {
  if (text.trim()) return text;
  throw new Error(refusal ? 'The model refused: ' + refusal : 'The model returned no text and no tool calls.');
}

/** Token usage from the known counts. The total, and an estimated cost when `pricing` is given, need both counts. */
export function estimate(input: number | undefined, output: number | undefined, pricing?: Pricing): Usage {
  const usage: Usage = {};
  if (input !== undefined) usage.inputTokens = input;
  if (output !== undefined) usage.outputTokens = output;
  if (input === undefined || output === undefined) return usage;
  usage.tokens = input + output;
  if (pricing) {
    usage.cost = (input * pricing.perMillionInput + output * pricing.perMillionOutput) / 1e6;
    usage.source = 'estimate';
    usage.pricing = pricing.reference;
  }
  return usage;
}

/** What a provider format needs to supply for one model call to go through Circuit. */
export interface ProviderCall<Reply> {
  /** Recorded as the model request. Keep it JSON. */
  input: Record<string, unknown>;
  /** Sends the real request, in live mode only. */
  send(signal: AbortSignal): Promise<Reply>;
  /** The provider reply in Circuit's normalized form, with usage. */
  normalize(reply: Reply): { result: ModelResponse; usage: Usage };
  /** A provider-shaped reply made from a scripted response, for mock mode. */
  synthesize(response: ModelResponse, usage: Readonly<Usage>): Reply;
}

/** Runs one model call through `ctx.callModel`: scripted in mock mode, the real client in live mode. */
export async function routeModelCall<Reply>(ctx: ExecutionContext, call: ProviderCall<Reply>): Promise<Reply> {
  let original: Reply | undefined;
  let usage: Readonly<Usage> = {};
  const response = await ctx.callModel(
    call.input,
    async (signal) => {
      original = await call.send(signal);
      return call.normalize(original);
    },
    (value) => {
      usage = value;
    },
  );
  return original ?? call.synthesize(response, usage);
}
