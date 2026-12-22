// One JSON request to a model provider. Outages become InfrastructureErrors, which Circuit retries;
// other failures stay plain errors, because retrying a bad request or a wrong key can't help.
import { errorMessage } from '../records.js';
import { isTransportFailure } from '../core.js';
import { InfrastructureError } from '../trials.js';

export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

export interface JSONRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  /** Milliseconds. */
  timeout: number;
  /** Cancels the request before its timeout. */
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/** HTTP statuses that mean the provider is busy or down. Anthropic uses 529 for "overloaded". */
function isOutage(status: number) {
  return status === 429 || status >= 500;
}

/** Runs one step of a request, and turns a timeout or a network failure into an InfrastructureError. */
async function reach<T>(request: JSONRequest, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    // The caller stopped the request, so nothing is wrong with the provider.
    if (request.signal?.aborted) throw error;
    if (error instanceof Error && error.name === 'TimeoutError')
      throw new InfrastructureError(
        // Judges and `createStructuredModel` both send requests here, so no setting is named.
        `Model request timed out after ${request.timeout} ms. Raise its timeout option.`,
        { cause: error },
      );
    if (!isTransportFailure(error)) throw error;
    throw new InfrastructureError('Evaluator request failed: ' + errorMessage(error), { cause: error });
  }
}

export async function postJSON(request: JSONRequest): Promise<unknown> {
  const deadline = AbortSignal.timeout(request.timeout);
  const response = await reach(request, async () =>
    (request.fetch ?? fetch)(request.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...request.headers },
      signal: request.signal ? AbortSignal.any([deadline, request.signal]) : deadline,
      body: JSON.stringify(request.body),
    }),
  );
  if (!response.ok) {
    const message = 'Evaluator request failed with HTTP ' + response.status;
    const failure = isOutage(response.status) ? new InfrastructureError(message) : Error(message);
    throw Object.assign(failure, { status: response.status });
  }
  return reach(request, async () => response.json());
}
