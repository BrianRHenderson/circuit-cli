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

/** Replacements by path, such as `chat.completions.create`. */
export type Routes = Readonly<Record<string, Function>>;

/**
 * A view of `root` where the methods named in `routes` are replaced, as far as it has them.
 * Everything else, including the original client, is untouched.
 */
function replaceMethods<T extends object>(root: T, routes: Routes, prefix = ''): T {
  return new Proxy(root, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      const path = prefix + String(key);
      if (typeof value === 'function') return Object.hasOwn(routes, path) ? routes[path] : value;
      const leads =
        value && typeof value === 'object' && Object.keys(routes).some((route) => route.startsWith(path + '.'));
      return leads ? replaceMethods(value, routes, path + '.') : value;
    },
  });
}

type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
interface ConfigurableClient {
  withOptions(options: Record<string, unknown>): object;
}
export const isConfigurable = (client: object): client is ConfigurableClient =>
  typeof (client as Partial<ConfigurableClient>).withOptions === 'function';

/** A copy of an SDK client that sends its requests through `fetch`. */
function withFetch<T extends object>(
  client: T & ConfigurableClient,
  fetch: Fetch,
  options: Record<string, unknown> = {},
): T {
  const copy = client.withOptions({ ...options, fetch }) as T & { fetch?: unknown };
  // A subclass with its own constructor can drop the option.
  if (copy !== client && 'fetch' in copy) copy.fetch = fetch;
  return copy;
}

/** What a `fetch` call sends, and where. */
function describeRequest(url: string | URL | Request, init?: RequestInit) {
  const request = url instanceof Request ? url : undefined;
  const href = request?.url ?? String(url);
  return {
    method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
    href,
    // Both SDKs probe `fetch` with a data: URL before an upload. It never reaches the network.
    probe: href.startsWith('data:'),
  };
}

/**
 * A copy of an SDK client that can't reach the network, for mock mode. The SDK's other methods keep
 * their own reference to the client, so only its `fetch` stops them all. The SDKs report a throwing
 * `fetch` as a connection error, so the fault is recorded on the execution too, with the request.
 * A client without `withOptions`, such as a hand-written fake, is returned as it is.
 */
function blockNetwork<T extends object>(client: T, ctx: ExecutionContext, wrapper: string, routes: Routes): T {
  if (!isConfigurable(client)) return client;
  const guard: Fetch = async (url, init) => {
    const { method, href, probe } = describeRequest(url, init);
    if (probe) return new Response();
    const { origin, pathname } = new URL(href);
    const error = Error(
      `${wrapper} blocked ${method} ${origin}${pathname} in mock mode. ` +
        `Only ${Object.keys(routes).join(', ')} can be scripted.`,
    );
    ctx.fault?.(error);
    throw error;
  };
  return withFetch(client, guard, { maxRetries: 0 });
}

/** An object that belongs to an SDK client, such as `client.chat`. */
const isResource = (value: unknown): value is object => !!value && typeof value === 'object' && '_client' in value;

/**
 * True when `copy` would act like `client`: the same plain settings, such as the base URL and key, and
 * no method that was replaced on only one of them, as a test's stub is.
 */
function actsLike(client: object, copy: object): boolean {
  // A key that comes from a function is only known after the first request.
  const { apiKey } = (client as { _options?: { apiKey?: unknown } })._options ?? {};
  return [...new Set([...Object.keys(client), ...Object.keys(copy)])].every((key) => {
    const a: unknown = Reflect.get(client, key);
    const b: unknown = Reflect.get(copy, key);
    if (isResource(a) && isResource(b)) return actsLike(a, b);
    // The SDKs keep request counters and caches in fields such as `_apiKeyInvocation`.
    if (key.startsWith('_') || (key === 'apiKey' && typeof apiKey === 'function')) return true;
    // A stub is a method of the object itself, where the SDK's are on its class.
    if (Object.hasOwn(client, key) !== Object.hasOwn(copy, key)) return a === b;
    const comparable = [a, b].every((value) => value !== null && ['object', 'function'].includes(typeof value));
    return comparable ? typeof a === typeof b : a === b;
  });
}

/**
 * A copy of an SDK client for live mode that reports the requests its other methods send. The routed
 * methods use the original client, so what this copy sends isn't in the record. A `GET` runs no
 * model. A client that can't be copied faithfully is returned as it is, because its live calls
 * matter more than this check.
 */
function observeNetwork<T extends object>(client: T, ctx: ExecutionContext): T {
  if (!isConfigurable(client) || !('fetch' in client)) return client;
  const original = client as { fetch: Fetch };
  try {
    const copy = withFetch(client as T & ConfigurableClient, async (url, init) => {
      const { method, probe } = describeRequest(url, init);
      if (method !== 'GET' && !probe) ctx.unrecorded?.('models');
      return original.fetch.call(undefined, url, init);
    });
    return actsLike(client, copy) ? copy : client;
  } catch {
    return client;
  }
}

/**
 * Runs one of the SDK's own helpers, such as `parse`, with `send` in place of its request. The helper
 * checks its input first and handles a scripted reply exactly like a real one. A live client that
 * can't be copied runs the helper itself, which leaves the call out of the record.
 */
export async function throughHelper(
  client: ConfigurableClient,
  ctx: ExecutionContext,
  path: string,
  send: () => Promise<unknown>,
  ...args: unknown[]
) {
  let failure: { error: unknown } | undefined;
  const answer: Fetch = async () => {
    try {
      return Response.json(await send());
    } catch (error) {
      failure = { error };
      throw error;
    }
  };
  let copy: ConfigurableClient;
  try {
    // Nothing is sent, so the copy needs no real key, and one from a function isn't asked for.
    copy = withFetch(client, answer, { maxRetries: 0, apiKey: 'unused' });
  } catch (error) {
    if (ctx.mode === 'mock') throw error;
    ctx.unrecorded?.('models');
    return callOriginal(client, path, ...args);
  }
  try {
    return await callOriginal(copy, path, ...args);
  } catch (error) {
    // The SDK reports whatever `fetch` throws as a connection error.
    throw failure ? failure.error : error;
  }
}

/**
 * The SDK clients' public methods that read private fields, which a proxy as `this` doesn't have, so
 * they run on the client. `post`, `getAPIList` and the like call these. Every other method keeps the
 * proxy, so a subclass's calls to the replaced method still go through Circuit.
 */
const privateFieldMethods: ReadonlySet<string | symbol> = new Set([
  'request',
  'requestAPIList',
  'fetchWithTimeout',
  'buildRequest',
  'buildURL',
]);

/**
 * `client` with the methods in `routes` replaced for one execution. In mock mode every other method is
 * cut off from the network; in live mode it lowers model coverage. `withOptions()` returns another
 * wrapped client. `routes` gets the client the wrapped one stands for.
 */
export function wrapClient<T extends object>(
  client: T,
  ctx: ExecutionContext,
  wrapper: string,
  routes: (client: T) => Routes,
  unsupported: Routes = {},
): T {
  const replaced = routes(client);
  const base = ctx.mode === 'mock' ? blockNetwork(client, ctx, wrapper, replaced) : observeNetwork(client, ctx);
  return new Proxy(replaceMethods(base, { ...replaced, ...unsupported }), {
    get(target, key, receiver) {
      if (key === 'withOptions' && isConfigurable(client))
        return (options: Record<string, unknown>) =>
          wrapClient(client.withOptions(options) as T, ctx, wrapper, routes, unsupported);
      const value = Reflect.get(target, key, receiver);
      return privateFieldMethods.has(key) && typeof value === 'function' ? value.bind(base) : value;
    },
  });
}

/** Calls the method at `path`, such as `chat.completions.create`, with `this` set to its owner. */
export function callOriginal(root: object, path: string, ...args: unknown[]): Promise<unknown> {
  const names = path.split('.');
  let owner: any = root;
  for (const name of names.slice(0, -1)) owner = owner[name];
  return owner[names.at(-1)!](...args);
}

/** Circuit's signal, plus the caller's own request signal if it passed one. */
export function withSignal<T extends { signal?: AbortSignal }>(options: T | undefined, signal: AbortSignal) {
  const own = options?.signal;
  // Circuit admits each call once. A retry must go through the same ledgers.
  return { ...options, maxRetries: 0, signal: own ? AbortSignal.any([own, signal]) : signal };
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
