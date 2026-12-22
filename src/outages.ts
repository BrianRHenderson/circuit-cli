// Which failures are an outage, so that Circuit retries them instead of blaming the agent.

const networkCodes = new Set([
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
interface ErrorFields {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  cause?: unknown;
}
/** `error` and what caused it, outermost first. Limited, because a chain can loop. */
function chain(error: unknown): ErrorFields[] {
  const links: ErrorFields[] = [];
  for (let current = error; current && typeof current === 'object' && links.length < 8; ) {
    links.push(current);
    current = (current as ErrorFields).cause;
  }
  return links;
}
/** An `InfrastructureError`, or a request that got no answer. It means an outage wherever it was thrown. */
function isNetworkFailure(error: unknown) {
  return chain(error).some(
    (e) =>
      e.name === 'InfrastructureError' ||
      (e.name === 'TypeError' && e.message === 'fetch failed') ||
      (typeof e.code === 'string' && networkCodes.has(e.code)),
  );
}
/** An HTTP status that says the server is busy or down. Apps use the same statuses for their own errors. */
function hasOutageStatus(error: unknown) {
  return chain(error).some((e) => {
    const status = typeof e.statusCode === 'number' ? e.statusCode : e.status;
    return typeof status === 'number' && (status === 429 || (status >= 500 && status < 600));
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
}
