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
function replaceMethod<T extends object>(root: T, path: readonly string[], replacement: Function): T {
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

interface ConfigurableClient {
  withOptions(options: Record<string, unknown>): object;
}
const isConfigurable = (client: object): client is ConfigurableClient =>
  typeof (client as Partial<ConfigurableClient>).withOptions === 'function';

/**
 * A copy of an SDK client that can't reach the network, for mock mode. The SDK's other methods keep
 * their own reference to the client, so only its `fetch` stops them all. The SDKs report a throwing
 * `fetch` as a connection error, so the fault is recorded on the execution too, with the request.
 * A client without `withOptions`, such as a hand-written fake, is returned as it is.
 */
function blockNetwork<T extends object>(client: T, ctx: ExecutionContext, wrapper: string, path: readonly string[]): T {
  if (!isConfigurable(client)) return client;
  const guard = async (url: string | URL | Request, init?: RequestInit) => {
    const request = url instanceof Request ? url : undefined;
    const href = request?.url ?? String(url);
    // Both SDKs probe `fetch` with a data: URL before an upload. It never reaches the network.
    if (href.startsWith('data:')) return new Response();
    const { origin, pathname } = new URL(href);
    const error = Error(
      `${wrapper} blocked ${init?.method ?? request?.method ?? 'GET'} ${origin}${pathname} in mock mode. ` +
        `Only ${path.join('.')} can be scripted.`,
    );
    ctx.fault?.(error);
    throw error;
  };
  const blocked = client.withOptions({ fetch: guard, maxRetries: 0 }) as T & { fetch?: unknown };
  // A subclass with its own constructor can drop the option.
  if (blocked !== client && 'fetch' in blocked) blocked.fetch = guard;
  return blocked;
}

/**
 * The SDK client's own request methods. They read private fields, which a proxy as `this` doesn't
 * have, so they run on the client, and so does a subclass's override of one. Any other method a
 * subclass adds keeps the proxy, so its calls to the replaced method still go through Circuit.
 */
const requestMethods: ReadonlySet<string | symbol> = new Set([
  'get',
  'post',
  'patch',
  'put',
  'delete',
  'request',
  'getAPIList',
  'requestAPIList',
]);

/**
 * `client` with the method at `path` replaced for one execution. In mock mode every other method is
 * cut off from the network. `withOptions()` returns another wrapped client. `replacement` gets the
 * client the wrapped one stands for.
 */
export function wrapClient<T extends object>(
  client: T,
  ctx: ExecutionContext,
  wrapper: string,
  path: readonly string[],
  replacement: (client: T) => Function,
): T {
  const base = ctx.mode === 'mock' ? blockNetwork(client, ctx, wrapper, path) : client;
  return new Proxy(replaceMethod(base, path, replacement(base)), {
    get(target, key, receiver) {
      if (key === 'withOptions' && isConfigurable(base))
        return (options: Record<string, unknown>) =>
          wrapClient(base.withOptions(options) as T, ctx, wrapper, path, replacement);
      const value = Reflect.get(target, key, receiver);
      return requestMethods.has(key) && typeof value === 'function' ? value.bind(base) : value;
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
