// The conditions around a run that a pair may differ in: its settings, its test file and the code it ran
// on. Pure, and part of `circuit-cli/report`. report-pairing.ts decides whether a difference counts.
import type { Execution } from './records.js';
import { hasMask } from './redaction.js';
import type { SavedCase } from './report-reader.js';
import { ranToTheEnd } from './workload.js';

/**
 * `config` and `test` are the hashes of the settings and of the test file, `framework` is Circuit's
 * version, `lockfile` the hash of the project's lockfile and `commit` its Git commit.
 *
 * @experimental Can change in a minor release.
 */
export const runConditions = ['config', 'test', 'framework', 'lockfile', 'commit'] as const;
/** @experimental Can change in a minor release. */
export type RunCondition = (typeof runConditions)[number];
export type ConditionValues = Readonly<Record<RunCondition, readonly string[]>>;

/** What stands for a value that a record doesn't have. */
const unknown = null;

/** The commit, and whether files differed from it. */
function commitOf({ gitCommit, gitDirty }: Execution['provenance']) {
  if (gitCommit === null) return unknown;
  return gitCommit + (gitDirty === undefined ? '+unknown' : gitDirty ? '+changes' : '');
}
/** A commit with changes, or from a report that doesn't say, stands for more than one state of the code. */
const isExact = (commit: string) => !commit.includes('+');

const readers: Record<Exclude<RunCondition, 'config'>, (provenance: Execution['provenance']) => string | null> = {
  test: ({ testHash }) => testHash,
  framework: ({ framework }) => framework,
  lockfile: ({ lockHash }) => lockHash,
  commit: commitOf,
};

type Reading = readonly (string | null)[];

/** The distinct values over all agent runs, with null for a run that doesn't say. Empty without a run. */
function readCondition(saved: SavedCase, condition: RunCondition): Reading {
  const values =
    condition === 'config'
      ? [saved.configHash]
      : saved.trials.flatMap(({ attempts }) =>
          attempts.flatMap(({ records }) => records.map(({ provenance }) => readers[condition](provenance))),
        );
  return [...new Set(values.map((value) => (value === null || hasMask(value) ? unknown : value)))];
}

const known = (values: Reading) => values.filter((value) => value !== unknown).sort();

/** The values that a case has for each condition, without gaps. */
export const conditionValues = (saved: SavedCase) =>
  Object.fromEntries(
    runConditions.map((condition) => [condition, known(readCondition(saved, condition))]),
  ) as unknown as ConditionValues;

/** `unknown`: nothing shows a difference, but a report has a gap, so they may not be equal. */
export type ConditionResult = 'same' | 'changed' | 'unknown';

/** What one side shows: its known values, whether every agent run has one, and whether a trial made every run. */
interface Shown {
  values: readonly string[];
  complete: boolean;
  ended: boolean;
}

function compareShown(before: Shown, after: Shown): ConditionResult {
  if (!before.values.length || !after.values.length) return 'unknown';
  const onlyBefore = before.values.some((value) => !after.values.includes(value));
  const onlyAfter = after.values.some((value) => !before.values.includes(value));
  if (!before.values.some((value) => after.values.includes(value))) return 'changed';
  // A gap may stand for the value that the other side has. So may a run that no trial reached, unless the side
  // has a value of its own instead.
  const lacksBefore = onlyBefore && after.complete && (after.ended || onlyAfter);
  const lacksAfter = onlyAfter && before.complete && (before.ended || onlyBefore);
  if (lacksBefore || lacksAfter) return 'changed';
  return !onlyBefore && !onlyAfter && before.complete && after.complete ? 'same' : 'unknown';
}

const withoutState = (shown: Shown): Shown => ({
  ...shown,
  values: shown.values.map((commit) => commit.split('+')[0]!),
});

export function compareCondition(before: SavedCase, after: SavedCase, condition: RunCondition): ConditionResult {
  const [left, right] = [readCondition(before, condition), readCondition(after, condition)];
  const shown = (saved: SavedCase, values: Reading): Shown => ({
    values: known(values),
    complete: values.length > 0 && !values.includes(unknown),
    ended: ranToTheEnd(saved),
  });
  const [earlier, later] = [shown(before, left), shown(after, right)];
  if (condition !== 'commit') return compareShown(earlier, later);
  // The commit itself can differ whatever is known about the state of its files.
  const commits = compareShown(withoutState(earlier), withoutState(later));
  if (commits !== 'same') return commits;
  const values = [...earlier.values, ...later.values];
  if (values.some((value) => value.endsWith('+unknown'))) return 'unknown';
  const files = compareShown(earlier, later);
  return files === 'same' && !values.every(isExact) ? 'unknown' : files;
}

/**
 * What the pairs of two reports show about one condition.
 *
 * @experimental Can change in a minor release.
 */
export interface ConditionSummary {
  /** The values of each report, over all its paired cases. A commit with changed files ends with `+changes`. */
  before: string[];
  after: string[];
  /** IDs of the pairs where it differs. */
  changed: string[];
  /** IDs of the pairs where the reports can't show that it's the same. */
  unknown: string[];
  /** How many pairs are known to have the same value. */
  same: number;
}

/** Sums up every condition over the cases that both reports have, whether or not a pair is matched. */
export function summarizeConditions(
  pairs: readonly { id: string; before?: SavedCase; after?: SavedCase }[],
): Record<RunCondition, ConditionSummary> {
  const paired = pairs.flatMap(({ id, before, after }) => (before && after ? [{ id, before, after }] : []));
  const summarize = (condition: RunCondition): ConditionSummary => {
    const values = (side: 'before' | 'after') =>
      [...new Set(paired.flatMap((pair) => conditionValues(pair[side])[condition]))].sort();
    const results = paired.map((pair) => ({
      id: pair.id,
      result: compareCondition(pair.before, pair.after, condition),
    }));
    const ids = (wanted: ConditionResult) => results.filter(({ result }) => result === wanted).map(({ id }) => id);
    return {
      before: values('before'),
      after: values('after'),
      changed: ids('changed'),
      unknown: ids('unknown'),
      same: ids('same').length,
    };
  };
  return Object.fromEntries(runConditions.map((condition) => [condition, summarize(condition)])) as Record<
    RunCondition,
    ConditionSummary
  >;
}
