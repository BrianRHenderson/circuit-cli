// Which evaluators are judges from defineJudge. Internal: evaluate() asks it for a judge's appeal.
import type { Evaluator } from './evaluation.js';
import type { SampleRates } from './appeals.js';

/** A judge's appeal settings, with the sample rates resolved. */
export interface AppealSettings {
  readonly judge: Evaluator;
  readonly sample: Readonly<SampleRates>;
  /** The first judge's instructions, which the appeals judge also gets. */
  readonly instructions?: string;
}
const judges = new WeakMap<Evaluator, AppealSettings | undefined>();

export function registerJudge(judge: Evaluator, appeal?: AppealSettings) {
  judges.set(judge, appeal);
}
export function isJudge(evaluator: Evaluator) {
  return judges.has(evaluator);
}
export function appealOf(evaluator: Evaluator) {
  return judges.get(evaluator);
}
