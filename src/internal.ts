// Shared helpers for src/ modules. Not re-exported from the package entry points.
import type { Coverage, ModelResponse } from './records.js';
import type { Verdict } from './matchers.js';

/** Largest delay setTimeout accepts. */
export const MAX_TIMER_MS = 2147483647;

/** Settles with `work`, or rejects with the signal's reason once it aborts. */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    ),
  ]);
}

export function usageCoverage(m: { tokens: number | null; cost: number | null }): Coverage {
  return m.tokens !== null && m.cost !== null
    ? 'complete'
    : m.tokens !== null || m.cost !== null
      ? 'partial'
      : 'unavailable';
}

export function toolCalls(response: ModelResponse) {
  return response.type === 'tool_calls' ? response.calls : response.type === 'tool_call' ? [response] : [];
}

export function verdictForName(name?: string): Verdict {
  if (name === 'InconclusiveError') return 'inconclusive';
  if (name === 'AssertionError' || name === 'CircuitFailure' || name === 'JestExtendError') return 'fail';
  return 'error';
}
