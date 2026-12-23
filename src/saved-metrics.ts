// The totals of a saved case, as the run recorded them. Nothing here is worked out again, because only the
// run knows what it couldn't measure. Part of `circuit-cli/report`, so nothing here may load Vitest.
import { z } from 'zod';

/**
 * A recorded number. Null when the run couldn't measure it, or when there was nothing to measure, which a
 * count of 0 in `executions` or `calls` shows. Absent when the report has no such field.
 */
type Measured = number | null;

/**
 * Token counts by kind. A total that is only known for some calls is absent, and the part that is known is
 * in the `partial` field instead.
 */
export interface SavedTokenCounts {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  partialInputTokens?: number;
  partialOutputTokens?: number;
  partialCachedTokens?: number;
  partialReasoningTokens?: number;
}
export interface SavedJudgeAppeals {
  /** Appeals that got a second verdict. */
  appealed: number;
  overturned: number;
  overturnRate: Measured;
}
/** Second opinions on inconclusive verdicts. */
export interface SavedAppeals {
  upheld: number;
  overturned: number;
  /** Appeals that the run budget stopped, so that the first verdict stood. */
  skipped: number;
  /** `overturned` as a share of `upheld` and `overturned`. Null without either. */
  overturnRate: Measured;
  /**
   * By judge name. A judge without one is `unnamed`. One whose name redaction treats as sensitive, such as
   * `credentials`, isn't here, but its appeals are in the counts above.
   */
  byJudge?: Record<string, SavedJudgeAppeals>;
}
/** What the judges and other evaluators of a case used. */
export interface EvaluatorMetrics extends SavedTokenCounts {
  /**
   * Recorded verdicts. An appealed verdict counts once, although two models were asked, and so does one that
   * the run budget stopped before the call. A check that a trial didn't reach isn't here,
   * and neither is one that ended in an error, such as an outage of the judge or its appeals judge.
   */
  calls?: number;
  /** Tokens and cost of the verdicts in `calls`, appeals included. What a check that ended in an error used isn't here. */
  tokens?: Measured;
  cost?: Measured;
  /** `cost` for each of `calls`. */
  averageCost?: Measured;
  appeals?: SavedAppeals;
}
/** Over all attempts of all trials of a case, retries included. */
export interface CaseMetrics extends SavedTokenCounts {
  /** Agent runs. */
  executions?: number;
  /** Of the time that one agent run took, in milliseconds, without its judges. */
  median?: Measured;
  p95?: Measured;
  /** Sums over the agent runs. Evaluators are only in `evaluator`. */
  modelCalls?: Measured;
  toolCalls?: Measured;
  tokens?: Measured;
  cost?: Measured;
  /** What is known when `tokens` or `cost` is null because some calls didn't report it. */
  partialTokens?: number;
  partialCost?: number;
  /** `cost` for each agent run. */
  averageCost?: Measured;
  evaluator?: EvaluatorMetrics;
}

const amount = z.number().nonnegative();
const measured = amount.nullable();
const count = z.int().nonnegative();
const tokenCounts = {
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  cachedTokens: count.optional(),
  reasoningTokens: count.optional(),
  partialInputTokens: count.optional(),
  partialOutputTokens: count.optional(),
  partialCachedTokens: count.optional(),
  partialReasoningTokens: count.optional(),
};
const judgeAppeals = z.object({ appealed: count, overturned: count, overturnRate: measured });
// Judge names are property names here, so redaction masks the counts of a judge with a sensitive name.
const maskedJudge = z.literal('[REDACTED]');
const appealsByJudge = z
  .record(z.string(), judgeAppeals.or(maskedJudge))
  .transform((judges) => Object.fromEntries(Object.entries(judges).flatMap(([name, saved]) => unmasked(name, saved))));

function unmasked(name: string, saved: SavedJudgeAppeals | z.infer<typeof maskedJudge>): [string, SavedJudgeAppeals][] {
  return typeof saved === 'string' ? [] : [[name, saved]];
}

/** Leaves out what it doesn't know. Every field is optional, because older versions recorded fewer. */
export const caseMetrics: z.ZodType<CaseMetrics> = z.object({
  ...tokenCounts,
  executions: count.optional(),
  median: measured.optional(),
  p95: measured.optional(),
  modelCalls: measured.optional(),
  toolCalls: measured.optional(),
  tokens: measured.optional(),
  cost: measured.optional(),
  partialTokens: count.optional(),
  partialCost: amount.optional(),
  averageCost: measured.optional(),
  evaluator: z
    .object({
      ...tokenCounts,
      calls: count.optional(),
      tokens: measured.optional(),
      cost: measured.optional(),
      averageCost: measured.optional(),
      appeals: z
        .object({
          upheld: count,
          overturned: count,
          skipped: count,
          overturnRate: measured,
          byJudge: appealsByJudge.optional(),
        })
        .optional(),
    })
    .optional(),
});
