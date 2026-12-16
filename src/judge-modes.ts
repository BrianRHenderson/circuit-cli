// Which judge a judge test grades: the judge as tests run it (with appeals), the first judge
// alone, or the appeals judge alone. Each mode is an Evaluator, so evaluate() needs no changes.
import type { Criterion, EvaluationFinding, Evaluator } from './evaluation.js';
import type { AppealingJudge, Judge } from './judges.js';

/** Any judge from defineJudge, with or without an appeals judge. */
export type AnyJudge = Judge<any> | AppealingJudge<any>;

/**
 * `pipeline` tests the judge with appeals at its sample rates, as tests run it. `off` tests the
 * first judge alone. `only` tests the appeals judge alone, with the first judge's instructions.
 */
export type AppealMode = 'pipeline' | 'off' | 'only';
export const appealModes: readonly AppealMode[] = ['pipeline', 'off', 'only'];

/** The judge's appeal settings, when it has an appeals judge. */
function appealOfJudge(judge: AnyJudge) {
  return judge.appeal;
}

/**
 * The evaluator a judge test hands to evaluate(). `off` and `only` wrap the judge in a plain
 * evaluator, which evaluate() never appeals.
 */
export function evaluatorForMode(judge: AnyJudge, mode: AppealMode = 'pipeline'): Evaluator {
  if (!appealModes.includes(mode)) throw Error(`appeal must be one of ${appealModes.join(', ')}.`);
  const appeal = appealOfJudge(judge);
  if (mode === 'pipeline') return judge;
  if (mode === 'off')
    return { budgetAware: judge.budgetAware, evaluate: (evidence, criterion, context) => judge.evaluate(evidence, criterion, context) };
  if (!appeal) throw Error(`appeal: 'only' needs a judge with an appeals judge, and ${judge.name} has none.`);
  const instructions = judge.instructions;
  return {
    budgetAware: appeal.judge.budgetAware,
    evaluate: (evidence, criterion, context) =>
      appeal.judge.evaluate(evidence, criterion, {
        ...context!,
        brief: Object.freeze({ ...context?.brief, ...(instructions ? { instructions } : {}) }),
      }),
  };
}

/** A criterion as one mode sees it. Appeal rates only mean something when appeals run. */
export function requirementForMode(requirement: Criterion, mode: AppealMode = 'pipeline'): Criterion {
  if (mode === 'pipeline' || requirement.appealSample === undefined) return requirement;
  const { appealSample: _rates, ...rest } = requirement;
  return rest;
}

/** How appeals changed a case's verdicts: wrong first verdicts they fixed, and right ones they broke. */
export function appealEffects(findings: readonly EvaluationFinding[], expected: EvaluationFinding['verdict']) {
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
