// What counts as a judge outside evaluate(): any defineJudge judge, recognised by its shape.
// evaluate() uses judge-registry.ts instead, which checks identity.
import type { AppealingJudge, Judge } from './judges.js';

/** Any judge from defineJudge, with or without an appeals judge. */
export type AnyJudge = Judge<any> | AppealingJudge<any>;

/**
 * Whether a value has a judge's shape. Checked by shape rather than identity, because a judge file
 * the CLI imports may load a different copy of Circuit than the CLI does.
 */
export function looksLikeJudge(value: unknown): value is AnyJudge {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AnyJudge>;
  return (
    typeof candidate.name === 'string' &&
    typeof candidate.evaluate === 'function' &&
    !!candidate.rubric &&
    typeof candidate.rubric === 'object'
  );
}
