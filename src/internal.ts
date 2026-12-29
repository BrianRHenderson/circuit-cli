// Shared helpers for src/ modules. Not re-exported from the package entry points.
import { z } from 'zod';
import type { Coverage, ModelResponse } from './records.js';
import type { Verdict } from './matchers.js';

export function liveCapabilityMessage(agent: { name: string } | ((...args: never[]) => unknown)) {
  return typeof agent === 'function'
    ? 'Live mode requires an explicit live adapter. Wrap the function in defineAdapter with capabilities.live: true.'
    : 'Adapter "' + agent.name + '" requires capabilities.live: true for live mode.';
}

/**
 * A deterministic setup problem, such as a live dispatch the adapter or config doesn't allow. The
 * trial is blocked and the remaining trials are not scheduled. Lives here so `config.ts` can throw it
 * without importing the trial scheduler.
 */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}

export class ModelInterruptedError extends Error {
  override name = 'ModelInterruptedError';
}

/** Find the original fault through wrappers. A cycle or unreadable cause ends the search. */
export function errorInChain<T extends Error>(
  error: unknown,
  type: abstract new (...args: never[]) => T,
): T | undefined {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' && !seen.has(current);) {
    if (current instanceof type) return current;
    seen.add(current);
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Largest delay setTimeout accepts. */
export const MAX_TIMER_MS = 2147483647;

/** Settles with `work`, or rejects with the signal's reason once it aborts. */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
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
    : m.tokens !== null || m.cost !== null || tokenFields.some((field) => m[field] !== undefined)
      ? 'partial'
      : 'unavailable';
}

/**
 * A part of a token total, such as cached input or reasoning output, or undefined when it exceeds the
 * total. Some providers count those outside the total; a count that can't be right is left out rather
 * than failing a call that was already paid for.
 */
export function partOf(count: number | null | undefined, total: number | null | undefined) {
  return count == null || (total != null && count > total) ? undefined : count;
}

export function toolCalls(response: ModelResponse) {
  return response.type === 'tool_calls' ? response.calls : response.type === 'tool_call' ? [response] : [];
}

/** A reply with tool calls, and the text the model wrote next to them unless it is blank. */
export function toolCallReply(calls: ReturnType<typeof toolCalls>, text: string): ModelResponse {
  return { type: 'tool_calls', ...(text.trim() && { text }), calls };
}

/** The reply's text, alone or next to tool calls. */
export function replyText(response: ModelResponse) {
  return response.type === 'tool_call' ? undefined : response.text;
}

export function verdictForName(name?: string): Verdict {
  if (name === 'InconclusiveError') return 'inconclusive';
  if (name === 'AssertionError' || name === 'CircuitFailure' || name === 'JestExtendError') return 'fail';
  return 'error';
}

/** Fails a trial for what happened in it, though no assertion threw. Not an error: it counts against the pass rate. */
export class TrialFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CircuitFailure';
  }
}

/** Per-run and per-test budget limits: counts are integers, cost is a decimal. */
export const budgetSchema = z.strictObject({
  modelCalls: z.int().nonnegative().optional(),
  cost: z.number().nonnegative().optional(),
});

/** Runs an evaluator's model call with no budget: what `modelCall` does outside a Circuit run. */
export async function unbudgetedModelCall<T>(call: () => Promise<{ value: T }>): Promise<T> {
  return (await call()).value;
}
