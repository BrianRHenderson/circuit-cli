// One judge-test case, without Vitest: judge it `repeats` times, sort the outcomes, and decide.
// judge-tests.ts registers the tests; this module holds the rules, so they can be tested directly.
import { evaluate, isBudgetBlockedFinding, type Criterion, type EvaluationFinding, type EvaluationScope, type Evaluator } from './evaluation.js';
import type { AppealMode } from './judge-modes.js';
import type { Redaction } from './redaction.js';
import type { Execution } from './records.js';

type Verdict = EvaluationFinding['verdict'];

export interface JudgeCaseRun {
  /** Verdicts the judge gave, in repeat order. */
  findings: EvaluationFinding[];
  /** Repeats the run budget stopped before the judge was called. Their verdicts are placeholders. */
  blocked: EvaluationFinding[];
  /** Repeats that threw, such as a provider outage. */
  errors: unknown[];
  /** Each repeat's outcome in order: the judge's verdict, or `error` for a blocked or failed repeat. */
  results: (Verdict | 'error')[];
}

/** Judges one case `repeats` times at once. Never throws for a single repeat; see `errors`. */
export async function judgeCase(
  record: Execution,
  requirement: Criterion,
  evaluator: Evaluator,
  repeats: number,
  scope: Omit<EvaluationScope, 'budget'> & { budget?: EvaluationScope['budget']; redaction?: Redaction } = {},
): Promise<JudgeCaseRun> {
  const { redaction, ...evaluationScope } = scope;
  const outcomes = await Promise.all(
    Array.from({ length: repeats }, () =>
      evaluate(record, requirement, evaluator, redaction, evaluationScope).then(
        (finding) => ({ finding }),
        (error: unknown) => ({ error }),
      ),
    ),
  );
  const run: JudgeCaseRun = { findings: [], blocked: [], errors: [], results: [] };
  for (const outcome of outcomes) {
    if ('error' in outcome) {
      run.errors.push(outcome.error);
      run.results.push('error');
    } else if (isBudgetBlockedFinding(outcome.finding)) {
      run.blocked.push(outcome.finding);
      run.results.push('error');
    } else {
      run.findings.push(outcome.finding);
      run.results.push(outcome.finding.verdict);
    }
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

/** How appeals changed a case's verdicts: wrong first verdicts they fixed, and right ones they broke. */
export function appealEffects(findings: readonly EvaluationFinding[], expected: Verdict) {
  let fixed = 0;
  let broke = 0;
  for (const finding of findings) {
    const appeal = finding.appeal;
    if (appeal?.status !== 'overturned') continue;
    if (finding.verdict === expected) fixed++;
    else if (appeal.original.verdict === expected) broke++;
  }
  return { fixed, broke };
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

/** Why a case failed, in one message. */
export function disagreementMessage(details: {
  judge: string;
  mode: AppealMode;
  caseId: string;
  expected: Verdict;
  findings: readonly EvaluationFinding[];
  minAgreement: number;
  critical: boolean;
}) {
  const verdicts = details.findings.map((finding) => finding.verdict);
  const result = judgeAgreement(verdicts, details.expected, details.critical, details.minAgreement);
  const effects = appealEffects(details.findings, details.expected);
  const label = details.mode === 'pipeline' ? details.judge : `${details.judge} (appeal: ${details.mode})`;
  return (
    `Judge ${label} gave ${verdicts.join(', ')} for case ${details.caseId}; expected ${details.expected}.` +
    (result.criticalFalsePass
      ? ' This critical case got a false pass.'
      : ` Agreement ${round(result.agreement)}, needs ${details.minAgreement}.`) +
    (effects.fixed || effects.broke ? ` Appeals fixed ${effects.fixed} and broke ${effects.broke} of these verdicts.` : '')
  );
}

/** Why a case is inconclusive when the run budget kept the judge from being called. */
export function blockedMessage(judge: string, caseId: string, run: JudgeCaseRun) {
  return `Judge ${judge} wasn't called for ${run.blocked.length} of ${run.results.length} repeats of case ${caseId}: ${run.blocked[0]!.explanation}`;
}
