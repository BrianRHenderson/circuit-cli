import { isDeepStrictEqual } from 'node:util';
import type { Execution } from './records.js';
import { stateFingerprint, type StateIgnore } from './state-compare.js';

/** How many executions left each state fingerprint, without ignored paths. */
export type StateCounts = Record<string, number>;

/**
 * Total variation distance at or above which a case's state distribution counts as changed.
 * Fixed on purpose: see docs/decisions.md (2026-12-21).
 */
export const STATE_CHANGE_TVD = 0.5;

/** Count executions with recorded state, including retries. Fully ignored state counts toward the empty state. */
export function countStates(records: readonly Execution[], ignore?: StateIgnore): StateCounts {
  // Fingerprints are hex, so a plain object is safe here.
  const counts: StateCounts = {};
  for (const record of records) {
    const id = stateFingerprint(record, ignore);
    if (id) counts[id] = (counts[id] ?? 0) + 1;
  }
  // Sorted keys keep saved baselines stable from run to run.
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

/** `state.ignore` as baselines store and compare it: deduplicated and sorted, so order and repeats don't matter. */
export function normalizeStateIgnore(ignore: StateIgnore | undefined): string[] {
  return [...new Set(ignore ?? [])].sort();
}

/** What a baseline row knows about state: counts (version 4) or only the distinct set (version 3). */
export interface StateEvidence {
  stateCounts?: StateCounts;
  states?: readonly string[];
}

export interface StateComparison {
  /** The state distribution changed. False when either side has no state, or the ignore list changed. */
  stateChanged: boolean;
  /** The baseline was saved with a different `state.ignore`, so state fingerprints weren't compared. */
  stateIgnoreChanged: boolean;
}

const count = (counts: StateCounts, key: string) => (Object.hasOwn(counts, key) ? counts[key]! : 0);
const total = (counts: StateCounts) => Object.values(counts).reduce((sum, n) => sum + n, 0);

/**
 * Whether two version 4 state distributions differ. With at least `minSamples` executions on both
 * sides, that is total variation distance >= STATE_CHANGE_TVD. Otherwise (or with no `minSamples`)
 * only distributions that share no fingerprint differ.
 */
export function distributionChanged(before: StateCounts, after: StateCounts, minSamples?: number): boolean {
  const nBefore = total(before),
    nAfter = total(after);
  if (nBefore === 0 || nAfter === 0) return false;
  const enough = minSamples !== undefined && nBefore >= minSamples && nAfter >= minSamples;
  if (!enough) return !Object.keys(before).some((key) => Object.hasOwn(after, key));
  // TVD = ½ Σ |b/nBefore − a/nAfter| >= T  ⇔  Σ |b·nAfter − a·nBefore| >= 2T·nBefore·nAfter.
  // Integers on the left, so the 0.5 boundary is exact.
  let sum = 0;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
    sum += Math.abs(count(before, key) * nAfter - count(after, key) * nBefore);
  return sum >= 2 * STATE_CHANGE_TVD * nBefore * nAfter;
}

/**
 * Compares the state a case's executions left in the baseline and now.
 * `ignore.before` is the baseline's stored list (version 4 only; undefined for older baselines).
 */
export function compareStates(
  before: StateEvidence | undefined,
  after: StateEvidence | undefined,
  options: { minSamples?: number; ignore: { before?: StateIgnore; after?: StateIgnore } },
): StateComparison {
  if (!before || !after?.stateCounts) return { stateChanged: false, stateIgnoreChanged: false };
  const stateIgnoreChanged =
    before.stateCounts !== undefined &&
    options.ignore.before !== undefined &&
    !isDeepStrictEqual(normalizeStateIgnore(options.ignore.before), normalizeStateIgnore(options.ignore.after));
  if (stateIgnoreChanged) return { stateChanged: false, stateIgnoreChanged };
  if (before.stateCounts)
    return { stateChanged: distributionChanged(before.stateCounts, after.stateCounts, options.minSamples), stateIgnoreChanged };
  // Version 3 only stored which states appeared: keep 0.7.0's set rule.
  const was = [...(before.states ?? [])].sort(),
    now = Object.keys(after.stateCounts).sort();
  return { stateChanged: was.length > 0 && now.length > 0 && !isDeepStrictEqual(was, now), stateIgnoreChanged };
}
