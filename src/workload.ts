// What each trial of a case ran, and whether two cases ran the same: the same inputs, in the same order,
// as often, under the same conditions. Pure, and part of `circuit-cli/report`.
import { fingerprint, type Execution } from './records.js';
import type { SavedCase, SavedTrial } from './report-reader.js';

/** A condition of one agent run, by the name of its field. Null when the record doesn't say. */
export type Conditions = Readonly<Record<string, string | null>>;
export interface Step {
  input: string | null;
  conditions: Conditions;
}
/** The agent runs of a trial's last attempt. Earlier attempts are retries, which repeat the same work. */
export interface TrialRun {
  steps: Step[];
  /** Only a trial that passed is known to have got through the whole test. Others may have stopped early. */
  complete: boolean;
  /**
   * The steps in groups, by the index after the last one of each. A group is a single run, or runs that
   * overlapped, whose order means nothing. Each group started after the one before it had finished.
   */
  groupEnds: number[];
}

/** Whether some trial got through the whole test, so its inputs and judged requirements are all there. */
export const ranToTheEnd = (saved: SavedCase) => saved.trials.some((trial) => trial.verdict === 'pass');

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortKey = ({ input, conditions }: Step) => JSON.stringify([input, conditions]);

/** Where every earlier run had finished before any later one started. Records are listed as they finish. */
function groupEndsOf(records: readonly Execution[]) {
  const starts = records.map(({ startedAt }) => Date.parse(startedAt));
  const ends = records.map(({ finishedAt }) => Date.parse(finishedAt));
  const firstStartFrom = [...starts, Infinity];
  for (let i = starts.length - 1; i >= 0; i--) firstStartFrom[i] = Math.min(starts[i]!, firstStartFrom[i + 1]!);
  let lastEnd = -Infinity;
  return ends.flatMap((end, i) => {
    lastEnd = Math.max(lastEnd, end);
    // Runs that follow each other can share a millisecond, so touching isn't overlapping.
    return lastEnd <= firstStartFrom[i + 1]! ? [i + 1] : [];
  });
}

const groupsOf = <T>(items: readonly T[], groupEnds: readonly number[]) =>
  groupEnds.map((end, i) => items.slice(groupEnds[i - 1] ?? 0, end));

function trialRun({ attempts, verdict }: SavedTrial, conditionsOf: (record: Execution) => Conditions): TrialRun {
  const { records } = attempts.at(-1)!;
  const groupEnds = groupEndsOf(records);
  const steps = records.map((record) => ({
    input: record.inputAvailable ? fingerprint(record.input) : null,
    conditions: conditionsOf(record),
  }));
  // One order for runs that overlapped, so that equal trials look equal.
  const sorted = groupsOf(steps, groupEnds).flatMap((group) =>
    group.sort((a, b) => compareText(sortKey(a), sortKey(b))),
  );
  return { steps: sorted, complete: verdict === 'pass', groupEnds };
}

/** What each planned trial ran. One without an outcome may have run anything. */
export function trialRuns(saved: SavedCase, conditionsOf: (record: Execution) => Conditions): TrialRun[] {
  const lost = Array.from({ length: Math.max(0, saved.counts.missing) }, () => ({
    steps: [],
    complete: false,
    groupEnds: [],
  }));
  return [...saved.trials.map((trial) => trialRun(trial, conditionsOf)), ...lost];
}

const greatestDivisor = (a: number, b: number): number => (b ? greatestDivisor(b, a % b) : a);

/** Each sequence of inputs, as the share of the trials that ran it and a hash. */
export function workloadFingerprints(runs: readonly TrialRun[]): string[] {
  const counts = new Map<string, number>();
  for (const { steps, groupEnds } of runs) {
    const inputs = steps.map(({ input }) => input);
    const groups = groupsOf(inputs, groupEnds);
    const hash = fingerprint(groups.map((group) => (group.length === 1 ? group[0]! : { overlapping: group })));
    counts.set(hash, (counts.get(hash) ?? 0) + 1);
  }
  return [...counts]
    .map(([hash, count]) => {
      const divisor = greatestDivisor(count, runs.length);
      return `${count / divisor}/${runs.length / divisor} ${hash}`;
    })
    .sort();
}

/** Whether each of the short list's runs can have its own counterpart in the long one, in any order. */
function fitsInAnyOrder(short: readonly Step[], long: readonly Step[], fits: (a: Step, b: Step) => boolean) {
  if (long.length === 1) return short.every((step) => fits(step, long[0]!));
  // What the short list doesn't have may be anything, so one more row takes the rest of the long one.
  const table = [...short.map((step) => long.map((other) => fits(step, other))), long.map(() => true)];
  return canPairAll(
    table,
    [...short.map(() => 1), long.length - short.length],
    long.map(() => 1),
  );
}

/** Whether one trial's runs are the start of the other's, or all of them. A condition that a record lacks fits any. */
function startsLike(short: TrialRun, long: TrialRun, fields: readonly string[]) {
  const fits = (a: Step, b: Step) =>
    (a.input === b.input || a.input === null || b.input === null) &&
    fields.every((field) => {
      const [left, right] = [a.conditions[field] ?? null, b.conditions[field] ?? null];
      return left === right || left === null || right === null;
    });
  // An order counts only where both trials have it: runs can overlap in one and just miss it in the other.
  const { length } = short.steps;
  const shared = long.groupEnds.filter((end) => end < length && short.groupEnds.includes(end));
  // The short trial may have stopped in the middle of a group.
  const last = long.groupEnds.find((end) => end >= length) ?? 0;
  const shortGroups = groupsOf(short.steps, [...shared, length]);
  const longGroups = groupsOf(long.steps, [...shared, last]);
  return shortGroups.every((group, i) => fitsInAnyOrder(group, longGroups[i]!, fits));
}

/**
 * Whether everything can be given a counterpart on the other side, when each side counts as a whole
 * however many it has. Used for the trials of two cases, and for overlapping runs of two trials. `fit` says
 * which kinds can be counterparts, and the counts how many there are of each kind. A maximum flow: each
 * kind sends or takes its share along the pairs that fit.
 */
function canPairAll(
  fit: readonly (readonly boolean[])[],
  rowCounts: readonly number[],
  columnCounts: readonly number[],
) {
  const [rows, columns] = [rowCounts.length, columnCounts.length];
  const total = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0);
  // Shares as whole numbers, so that nothing is rounded.
  const supply = rowCounts.map((count) => count * total(columnCounts));
  const demand = columnCounts.map((count) => count * total(rowCounts));
  const flow = fit.map(() => Array<number>(columns).fill(0));

  /** Finds a way from a row with supply left to a column with demand left, rerouting others, and uses it. */
  function augment() {
    const cameFrom = Array<number | undefined>(columns);
    const reachedBy = Array<number | undefined>(rows);
    const queue = supply.flatMap((left, row) => (left ? [row] : []));
    const seen = new Set(queue);
    for (const row of queue)
      for (let column = 0; column < columns; column++) {
        if (!fit[row]![column] || cameFrom[column] !== undefined) continue;
        cameFrom[column] = row;
        if (demand[column]) return send(column, cameFrom, reachedBy);
        for (let other = 0; other < rows; other++)
          if (flow[other]![column] && !seen.has(other)) {
            seen.add(other);
            reachedBy[other] = column;
            queue.push(other);
          }
      }
    return false;
  }
  function send(end: number, cameFrom: (number | undefined)[], reachedBy: (number | undefined)[]) {
    const path: { row: number; column: number; back?: number }[] = [];
    for (let column: number | undefined = end; column !== undefined;) {
      const row: number = cameFrom[column]!;
      const back: number | undefined = reachedBy[row];
      path.push({ row, column, back });
      column = back;
    }
    const start = path.at(-1)!.row;
    const rerouted = path.flatMap(({ row, back }) => (back === undefined ? [] : [flow[row]![back]!]));
    const amount = Math.min(supply[start]!, demand[end]!, ...rerouted);
    for (const { row, column, back } of path) {
      flow[row]![column]! += amount;
      if (back !== undefined) flow[row]![back]! -= amount;
    }
    supply[start]! -= amount;
    demand[end]! -= amount;
    return true;
  }
  while (augment());
  return supply.every((left) => !left);
}

/** The kinds of trial on one side, with how many there are of each. */
function kindsOf(runs: readonly TrialRun[], fields: readonly string[]) {
  const kinds = new Map<string, { run: TrialRun; count: number }>();
  for (const run of runs) {
    const steps = run.steps.map(({ input, conditions }) => [
      input,
      ...fields.map((field) => conditions[field] ?? null),
    ]);
    const key = JSON.stringify([run.complete, run.groupEnds, steps]);
    const kind = kinds.get(key);
    if (kind) kind.count++;
    else kinds.set(key, { run, count: 1 });
  }
  return [...kinds.values()];
}

/**
 * Compares what two sides ran, with the given conditions of each run. Trial order doesn't matter, and
 * neither does the number of trials, only the share of them that ran something.
 *
 * A trial that didn't pass may have stopped before its later runs. If its own side shows how it would have
 * gone on, it counts as that. If only the other side does, the result is `unknown`.
 */
export function compareWorkloads(
  before: readonly TrialRun[],
  after: readonly TrialRun[],
  fields: readonly string[] = [],
): 'same' | 'changed' | 'unknown' {
  if (!before.length || !after.length) return before.length === after.length ? 'same' : 'unknown';
  const [left, right] = [kindsOf(before, fields), kindsOf(after, fields)];
  const sameLength = (a: TrialRun, b: TrialRun) => a.steps.length === b.steps.length;
  const equal = (a: TrialRun, b: TrialRun) => sameLength(a, b) && startsLike(a, b, fields);
  function compare(a: TrialRun, b: TrialRun) {
    const [short, long, own] = a.steps.length <= b.steps.length ? [a, b, left] : [b, a, right];
    const possible = (sameLength(short, long) || !short.complete) && startsLike(short, long, fields);
    const shown = possible && (sameLength(short, long) || own.some(({ run }) => equal(run, long)));
    return { possible, shown };
  }
  const pairs = left.map((a) => right.map((b) => compare(a.run, b.run)));
  const all = (kind: 'possible' | 'shown') =>
    canPairAll(
      pairs.map((row) => row.map((pair) => pair[kind])),
      left.map(({ count }) => count),
      right.map(({ count }) => count),
    );
  return all('shown') ? 'same' : all('possible') ? 'unknown' : 'changed';
}
