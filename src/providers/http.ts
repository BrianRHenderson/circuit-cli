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
  fetch?: typeof fetch;
}

/** HTTP statuses that mean the provider is busy or down. Anthropic uses 529 for "overloaded". */
function isOutage(status: number) {
  return status === 429 || status >= 500;
}

export async function postJSON(request: JSONRequest): Promise<unknown> {
  let response: Response;
  try {
    response = await (request.fetch ?? fetch)(request.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...request.headers },
      signal: AbortSignal.timeout(request.timeout),
      body: JSON.stringify(request.body),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    if (!timedOut && !isTransportFailure(error)) throw error;
    const reason = errorMessage(error);
    throw new InfrastructureError('Evaluator request failed: ' + reason, { cause: error });
  }
  if (!response.ok) {
    const message = 'Evaluator request failed with HTTP ' + response.status;
    const failure = isOutage(response.status) ? new InfrastructureError(message) : Error(message);
    throw Object.assign(failure, { status: response.status });
  }
  return response.json();
}
