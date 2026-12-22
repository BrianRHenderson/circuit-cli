// Which evaluators are judges from defineJudge. Internal: evaluate() asks it for a judge's appeal.
import type { Evaluator } from './evaluation.js';

/** A judge's appeals judge, and what it is told. */
export interface AppealSettings {
  readonly judge: Evaluator;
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
