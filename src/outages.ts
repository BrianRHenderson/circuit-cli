// Which failures are an outage, so that Circuit retries them instead of blaming the agent.

export const networkCodes: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
// The AI SDK's mark on its `RetryError`. A registered symbol, so it matches any copy of the `ai` package.
const retryError = Symbol.for('vercel.ai.error.AI_RetryError');
export interface ErrorFields {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  cause?: unknown;
  lastError?: unknown;
  [retryError]?: unknown;
}
// An SDK error can expose fields through getters. A broken one must not replace the original failure.
export function field(error: ErrorFields, key: keyof ErrorFields) {
  try {
    return error[key];
  } catch {
    return undefined;
  }
}
/** How a field of an error is read. Only what decides may use `field`, because a getter can change its answer. */
type Read = typeof field;
/** What led to `error`. A `RetryError` has no `cause`: the provider's error is its `lastError`. */
export function causeOf(error: ErrorFields, read: Read = field) {
  const cause = read(error, 'cause');
  if (cause !== undefined) return cause;
  return read(error, retryError) === true ? read(error, 'lastError') : undefined;
}
/** `error` and what caused it, outermost first. Limited, because a chain can loop. */
export function chain(error: unknown, read?: Read): ErrorFields[] {
  const links: ErrorFields[] = [];
  for (let current = error; current && typeof current === 'object' && links.length < 8;) {
    links.push(current);
    current = causeOf(current as ErrorFields, read);
  }
  return links;
}
export class InfrastructureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'InfrastructureError';
  }
}
/** By class, so a subclass can have its own name, and by name, for an error of another copy of Circuit. */
function isDeclaredOutage(error: ErrorFields) {
  return error instanceof InfrastructureError || field(error, 'name') === 'InfrastructureError';
}
/** Outside an execution only a declared outage, directly or as a cause, triggers a retry. */
export function hasDeclaredOutage(error: unknown) {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; depth++) {
    if (isDeclaredOutage(current)) return true;
    current = field(current, 'cause');
  }
  return false;
}
/** An `InfrastructureError`, or a request that got no answer. It means an outage wherever it was thrown. */
function isNetworkFailure(error: unknown) {
  return chain(error).some((e) => {
    if (isDeclaredOutage(e)) return true;
    if (field(e, 'name') === 'TypeError' && field(e, 'message') === 'fetch failed') return true;
    const code = field(e, 'code');
    return typeof code === 'string' && networkCodes.has(code);
  });
}
/** The number that an error has as its HTTP status, if any. */
export function httpStatus(error: ErrorFields, read: Read = field) {
  const statusCode = read(error, 'statusCode');
  const status = typeof statusCode === 'number' ? statusCode : read(error, 'status');
  return typeof status === 'number' ? status : undefined;
}
/** An HTTP status that says the server is busy or down. Apps use the same statuses for their own errors. */
function hasOutageStatus(error: unknown) {
  return chain(error).some((e) => {
    const status = httpStatus(e);
    return status !== undefined && (status === 429 || (status >= 500 && status < 600));
  });
}
/**
 * True when `error`, or any error in its `cause` chain, is an `InfrastructureError`, a network
 * failure such as Node's `fetch failed` or `ECONNREFUSED`, or carries an HTTP 429 or 5xx
 * `status`/`statusCode`. Circuit applies the HTTP part only to errors from a model call. Pass this
 * function as an adapter's `isInfrastructure` to apply all of it to everything the agent throws.
 */
export function isTransportFailure(error: unknown): boolean {
  return isNetworkFailure(error) || hasOutageStatus(error);
}

/**
 * An adapter's `isInfrastructure`. `true` and `false` decide, and `undefined` leaves the default. The
 * answer is checked, because tests often run without type checks.
 */
type Rule = (error: unknown) => unknown;

/** The rule's answer. A promise is always truthy, so anything else is a broken rule. */
function askRule(rule: Rule, error: unknown) {
  const answer = rule(error);
  if (answer === undefined || typeof answer === 'boolean') return answer;
  // An async rule that rejects would otherwise end the whole run.
  Promise.resolve(answer).catch(() => {});
  throw Error('isInfrastructure must return true, false or undefined');
}

/** Tells outages from the agent's own failures, for one execution. */
export class OutageDetector {
  private readonly fromModel = new WeakSet<object>();

  /** Notes that a model call threw `error`, so an HTTP status on it is the provider's. */
  modelCallFailed(error: unknown) {
    if (error && typeof error === 'object') this.fromModel.add(error);
  }
  isOutage(error: unknown) {
    return isNetworkFailure(error) || chain(error).some((e) => this.fromModel.has(e) && hasOutageStatus(e));
  }
  /**
   * Whether `error` is an outage. Pass the adapter's `rule` only for an error the agent threw. Its
   * answer overrules the default. A broken rule leaves the default, and what broke it is returned,
   * not thrown.
   */
  judge(error: unknown, rule?: Rule): { outage: boolean; broken?: { error: unknown } } {
    let broken: { error: unknown } | undefined;
    try {
      const answer = rule && askRule(rule, error);
      if (answer !== undefined) return { outage: answer };
    } catch (thrown) {
      broken = { error: thrown };
    }
    return { outage: this.isOutage(error), broken };
  }
}
