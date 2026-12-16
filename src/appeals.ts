// Appeals: which first verdicts go to the appeals judge, and how the outcome is recorded.
// evaluate() runs the calls; this module holds the rules, so they can be read in one place.
import { errorMessage } from './records.js';
import type { z } from 'zod';
import type { appealSchema, sampleRatesSchema } from './evaluation-schema.js';
import type { EvaluationFinding } from './evaluation.js';

/** The share of each verdict kind that goes to the appeals judge, from 0 (never) to 1 (always). */
export type SampleRates = z.infer<typeof sampleRatesSchema>;
export type Appeal = z.infer<typeof appealSchema>;

/** Without `sample`, only inconclusive verdicts are appealed. */
export const defaultSampleRates: Readonly<SampleRates> = Object.freeze({ inconclusive: 1 });

/** The rate a verdict is appealed at. A kind the rates leave out is never appealed. */
export function appealRate(rates: Readonly<SampleRates>, verdict: EvaluationFinding['verdict']) {
  return rates[verdict] ?? 0;
}

/** Each verdict is drawn on its own, so a rate of 0.1 appeals about one verdict in ten. */
export function picked(rate: number, random: () => number = Math.random) {
  return rate >= 1 || (rate > 0 && random() < rate);
}

/** The appeals judge's verdict replaces the first one, which the finding keeps. */
export function decided(
  first: EvaluationFinding,
  second: EvaluationFinding,
  rate: number,
): EvaluationFinding {
  const { verdict, explanation, evidence, evaluator, usage } = first;
  return {
    ...second,
    ...(first.judge ? { judge: first.judge } : {}),
    appeal: {
      status: second.verdict === first.verdict ? 'upheld' : 'overturned',
      rate,
      original: { verdict, explanation, evidence, evaluator, ...(usage ? { usage } : {}) },
    },
  };
}

/** The appeal couldn't run, so the first verdict stands. */
export function skipped(
  first: EvaluationFinding,
  rate: number,
  reason: 'max-appeals' | 'budget',
): EvaluationFinding {
  return { ...first, appeal: { status: 'skipped', reason, rate } };
}

/**
 * The appeals judge failed after a verdict was picked for appeal. The assertion is an error: a
 * picked verdict never counts without its review. `original` keeps the first verdict for debugging,
 * and an outage in `cause` is retried like any other.
 */
export class AppealError extends Error {
  constructor(
    readonly original: EvaluationFinding,
    cause: unknown,
  ) {
    const reason = errorMessage(cause);
    super(`The appeals judge failed, so the first verdict (${original.verdict}) can't count: ${reason}`, {
      cause,
    });
    this.name = 'AppealError';
  }
}
