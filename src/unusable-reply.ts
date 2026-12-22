// What happens when a judge answers but its answer can't count: it broke the reply format or cited
// evidence that isn't there. Such a requirement stays undecided, which is what an appeal is for.
import type { EvaluationFinding } from './evaluation.js';

/** Why one reply can't be used, in words that also tell the judge what to fix. */
export class UnusableReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnusableReplyError';
  }
}

/** The judge gave no usable reply, also after its second try. `finding` is the inconclusive verdict that says so. */
export class NoVerdictError extends Error {
  constructor(readonly finding: EvaluationFinding) {
    super(finding.explanation);
    this.name = 'NoVerdictError';
  }
}

/** Findings evaluate() made because a reply couldn't be used. Identity, not a field, marks them. */
const withoutVerdict = new WeakSet<EvaluationFinding>();
export function markNoVerdict(finding: EvaluationFinding) {
  withoutVerdict.add(finding);
  return finding;
}
/** True when `finding`, as evaluate() returned it, is inconclusive because the judge gave no usable reply. */
export function isNoVerdictFinding(finding: EvaluationFinding) {
  return withoutVerdict.has(finding);
}
