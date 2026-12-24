// When two judge cases ask the same question, and whether their labels agree. Reads cases only: files and
// their format are in judge-cases.ts.
import { dirname, resolve } from 'node:path';
import type { JudgeCase } from './judge-cases.js';
import type { AnyJudge } from './judge-shape.js';
import { fingerprint } from './records.js';

/** One label in a conflict. Never has the case's content, which can be private. */
export interface LabeledCase {
  id: string;
  expected: JudgeCase['expected'];
  /** Whether a person settled this label. */
  reviewed: boolean;
  /** Where the case was read, when `readJudgeCases` or `parseJudgeCases` returned it. */
  source?: string;
  line?: number;
}
/**
 * Cases that give the judge the same evidence, criterion and task, but expect different verdicts.
 *
 * @experimental Can change in a minor release.
 */
export interface JudgeCaseConflict {
  /** `reviewed`: reviewed labels contradict each other. `draft`: a label that isn't reviewed is involved, and the reviewed ones agree. */
  kind: 'reviewed' | 'draft';
  /** Every case with that content, in the order given. */
  cases: LabeledCase[];
}
/** @experimental Can change in a minor release. */
export interface JudgeCaseLint {
  conflicts: JudgeCaseConflict[];
  /** Cases with a `record`. Only its path was compared, so a conflict with another file or with inline content isn't found. */
  comparedByPath: LabeledCase[];
}

/** Where cases were read. Kept apart from the case, which is written back to files as it is. */
const positions = new WeakMap<JudgeCase, { source: string; line: number }>();
export function rememberPosition(item: JudgeCase, source: string, line: number) {
  positions.set(item, { source, line });
}
/** A copy of `item` that counts as read where `original` was. A new object, so that `item` keeps no position. */
export function withPositionOf(original: JudgeCase, item: JudgeCase): JudgeCase {
  const copy = { ...item };
  const position = positions.get(original);
  if (position) positions.set(copy, position);
  return copy;
}

function describeCase(item: JudgeCase): LabeledCase {
  return { id: item.id, expected: item.expected, reviewed: !!item.reviewed, ...positions.get(item) };
}

/** A tool call as the judge sees it: what a case leaves out has a default, and a failed call has no result. */
function visibleCall({ name, input = {}, result = null, error }: NonNullable<JudgeCase['toolCalls']>[number]) {
  return error === undefined ? { name, input, result } : { name, input, error };
}

/** The requirement behind a rubric key. A key that the judge doesn't have, even `constructor`, stays as it is. */
function criterionContent({ criterion }: JudgeCase, judge?: AnyJudge) {
  if (typeof criterion !== 'string' || !judge || !Object.hasOwn(judge.rubric, criterion)) return criterion;
  return judge.rubric[criterion];
}

/**
 * Identifies a case by what the judge sees, ignoring its ID, verdict and review state. A record's path is
 * relative to `caseFile`. With the judge, a rubric key counts as the requirement that it stands for.
 */
export function caseContentHash(item: JudgeCase, caseFile = positions.get(item)?.source ?? '', judge?: AnyJudge) {
  const { task, input, output, toolCalls, record } = item;
  return fingerprint({
    criterion: criterionContent(item, judge),
    task: task ?? null,
    input: input ?? null,
    output: output ?? null,
    toolCalls: (toolCalls ?? []).map(visibleCall),
    record: record === undefined ? null : resolve(dirname(caseFile), record),
  });
}

/** The conflict between cases with the same content, or undefined when their labels agree. */
export function conflictBetween(cases: readonly JudgeCase[]): JudgeCaseConflict | undefined {
  const verdicts = (items: readonly JudgeCase[]) => new Set(items.map((item) => item.expected)).size;
  if (verdicts(cases) < 2) return undefined;
  return {
    kind: verdicts(cases.filter((item) => item.reviewed)) > 1 ? 'reviewed' : 'draft',
    cases: cases.map(describeCase),
  };
}

/** Says which cases contradict each other, in one line without their content. */
export function conflictMessage({ kind, cases }: JudgeCaseConflict) {
  const labels = cases.map(
    ({ id, expected, reviewed, source, line }) =>
      `${id} (${expected}, ${reviewed ? 'reviewed' : 'not reviewed'}${line ? `, ${source} line ${line}` : ''})`,
  );
  return `${kind === 'reviewed' ? 'Reviewed judge cases' : 'Judge cases'} with the same content expect different verdicts: ${labels.join(', ')}.`;
}

/**
 * Finds cases that ask the judge the same question and expect different answers. It changes nothing and
 * doesn't throw for a conflict: two people may label the same content on purpose. Pass the cases of several
 * files together to compare them.
 *
 * @experimental Can change in a minor release.
 */
export function lintJudgeCases(cases: readonly JudgeCase[], options: { judge?: AnyJudge } = {}): JudgeCaseLint {
  const sameContent = new Map<string, JudgeCase[]>();
  for (const item of cases) {
    const hash = caseContentHash(item, undefined, options.judge);
    sameContent.set(hash, [...(sameContent.get(hash) ?? []), item]);
  }
  return {
    conflicts: [...sameContent.values()].flatMap((items) => conflictBetween(items) ?? []),
    comparedByPath: cases.filter((item) => item.record !== undefined).map(describeCase),
  };
}
