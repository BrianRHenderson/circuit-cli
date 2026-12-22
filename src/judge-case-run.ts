// One judge-test case, without Vitest: judge it `repeats` times, sort the outcomes, and decide.
// judge-tests.ts registers the tests; this module holds the rules, so they can be tested directly.
import {
  evaluate,
  isBudgetBlockedFinding,
  type Criterion,
  type EvaluationFinding,
  type EvaluationScope,
  type Evaluator,
} from './evaluation.js';
import { DEFAULT_JUDGE_CONCURRENCY, mapConcurrently } from './concurrency.js';
import { isNoVerdictFinding } from './unusable-reply.js';
import type { Redaction } from './redaction.js';
import type { Execution } from './records.js';

type Verdict = EvaluationFinding['verdict'];

export interface JudgeCaseRun {
  /** Verdicts the judge gave, in repeat order. */
  findings: EvaluationFinding[];
  /** Repeats the run budget stopped before the judge was called. Their verdicts are placeholders. */
  blocked: EvaluationFinding[];
  /** Repeats in which the judge gave no usable reply. Not verdicts, so they can't match an expected `inconclusive`. */
  unusable: EvaluationFinding[];
  /** Repeats that threw, such as a provider outage. */
  errors: unknown[];
}

/** Judges one case `repeats` times, `concurrency` at once. After an error no other repeat starts. Never throws for a single repeat; see `errors`. */
export async function judgeCase(
  record: Execution,
  requirement: Criterion,
  evaluator: Evaluator,
  repeats: number,
  scope: EvaluationScope & { redaction?: Redaction; concurrency?: number } = {},
): Promise<JudgeCaseRun> {
  const { redaction, concurrency = DEFAULT_JUDGE_CONCURRENCY, ...evaluationScope } = scope;
  let failed = false;
  const outcomes = await mapConcurrently(Array.from({ length: repeats }), concurrency, async () => {
    if (failed) return undefined;
    try {
      return { finding: await evaluate(record, requirement, evaluator, redaction, evaluationScope) };
    } catch (error) {
      failed = true;
      return { error };
    }
  });
  const run: JudgeCaseRun = { findings: [], blocked: [], unusable: [], errors: [] };
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if ('error' in outcome) run.errors.push(outcome.error);
    else if (isBudgetBlockedFinding(outcome.finding)) run.blocked.push(outcome.finding);
    else if (isNoVerdictFinding(outcome.finding)) run.unusable.push(outcome.finding);
    else run.findings.push(outcome.finding);
  }
  return run;
}

/** Whether a case's verdicts meet its expectation. */
export function judgeAgreement(
  verdicts: readonly Verdict[],
  expected: Verdict,
  critical: boolean,
  minAgreement: number,
) {
  const agreement = verdicts.filter((verdict) => verdict === expected).length / verdicts.length;
  const criticalFalsePass = critical && expected === 'fail' && verdicts.includes('pass');
  return { agreement, criticalFalsePass, pass: agreement >= minAgreement && !criticalFalsePass };
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

/** Why a case failed, in one message. */
export function disagreementMessage(details: {
  judge: string;
  caseId: string;
  expected: Verdict;
  findings: readonly EvaluationFinding[];
  minAgreement: number;
  result: ReturnType<typeof judgeAgreement>;
}) {
  const { result } = details;
  const verdicts = details.findings.map((finding) => finding.verdict);
  return (
    `Judge ${details.judge} gave ${verdicts.join(', ')} for case ${details.caseId}; expected ${details.expected}.` +
    (result.criticalFalsePass
      ? ' This critical case got a false pass.'
      : ` Agreement ${round(result.agreement)}, needs ${details.minAgreement}.`)
  );
}

function repeatCount(run: JudgeCaseRun) {
  return run.findings.length + run.blocked.length + run.unusable.length + run.errors.length;
}

/** Why a case is inconclusive when the run budget kept the judge from being called. */
export function blockedMessage(judge: string, caseId: string, run: JudgeCaseRun) {
  return `Judge ${judge} wasn't called for ${run.blocked.length} of ${repeatCount(run)} repeats of case ${caseId}: ${run.blocked[0]!.explanation}`;
}

/** Why a case is an error when the judge's replies couldn't be used. */
export function unusableMessage(judge: string, caseId: string, run: JudgeCaseRun) {
  return `Judge ${judge} gave no verdict for ${run.unusable.length} of ${repeatCount(run)} repeats of case ${caseId}: ${run.unusable[0]!.explanation}`;
}
