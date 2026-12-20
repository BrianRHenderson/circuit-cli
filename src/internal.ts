// Shared helpers for src/ modules. Not re-exported from the package entry points.
import { z } from 'zod';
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

export const partialField = {
  inputTokens: 'partialInputTokens',
  outputTokens: 'partialOutputTokens',
  cachedTokens: 'partialCachedTokens',
  reasoningTokens: 'partialReasoningTokens',
} as const;
export type TokenField = keyof typeof partialField;
export const tokenFields = Object.keys(partialField) as TokenField[];
export type TokenCounts = Partial<Record<TokenField, number>>;

export function usageCoverage(m: { tokens: number | null; cost: number | null } & TokenCounts): Coverage {
  return m.tokens !== null && m.cost !== null
    ? 'complete'
    : m.tokens !== null || m.cost !== null || tokenFields.some(field => m[field] !== undefined)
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

/** Per-run and per-test budget limits: counts are integers, cost is a decimal. */
export const budgetSchema = z.strictObject({
  modelCalls: z.int().nonnegative().optional(),
  steps: z.int().nonnegative().optional(),
  cost: z.number().nonnegative().optional(),
});

/** Runs an evaluator's model call with no budget: what `modelCall` does outside a Circuit run. */
export async function unbudgetedModelCall<T>(call: () => Promise<{ value: T }>): Promise<T> {
  return (await call()).value;
}
