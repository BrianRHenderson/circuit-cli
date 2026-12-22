// Appeals: how the outcome of a second opinion on an inconclusive verdict is recorded.
// evaluate() runs the calls.
import { errorMessage } from './records.js';
import type { z } from 'zod';
import type { appealSchema } from './evaluation-schema.js';
import type { EvaluationFinding } from './evaluation.js';

export type Appeal = z.infer<typeof appealSchema>;

/** The appeals judge's verdict replaces the first one, which the finding keeps. */
export function decided(first: EvaluationFinding, second: EvaluationFinding): EvaluationFinding {
  const { verdict, explanation, evidence, evaluator, usage } = first;
  return {
    ...second,
    ...(first.judge ? { judge: first.judge } : {}),
    appeal: {
      status: second.verdict === first.verdict ? 'upheld' : 'overturned',
      original: { verdict, explanation, evidence, evaluator, ...(usage ? { usage } : {}) },
    },
  };
}

/** The run budget blocked the appeal, so the first verdict stands. */
export function skipped(first: EvaluationFinding): EvaluationFinding {
  return { ...first, appeal: { status: 'skipped', reason: 'budget' } };
}

/**
 * The appeals judge failed, so nothing settled the first verdict and the assertion is an error.
 * `original` keeps the first verdict for debugging, and an outage in `cause` is retried like any other.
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
