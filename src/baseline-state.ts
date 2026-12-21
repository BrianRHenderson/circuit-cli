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

/**
 * Fewest executions with state, on each side, for the frequency check. At 1 or 2 executions it
 * gives the same answers as the old set rule and warns more often by chance than the
 * shared-state fallback, so below 3 the fallback applies whatever `minSamples` is.
 */
export const STATE_FREQUENCY_MIN_SAMPLES = 3;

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
  /** The state distribution changed. False when either side has no state. */
  stateChanged: boolean;
  /**
   * Both rows exist and the baseline was saved with a different `state.ignore`. The caller then
   * passes current counts made with the baseline's list, so the comparison still runs.
   */
  stateIgnoreChanged: boolean;
}

const count = (counts: StateCounts, key: string) => (Object.hasOwn(counts, key) ? counts[key]! : 0);
const total = (counts: StateCounts) => Object.values(counts).reduce((sum, n) => sum + n, 0);

/**
 * Whether two version 4 state distributions differ. With at least `minSamples` (and at least
 * STATE_FREQUENCY_MIN_SAMPLES) executions on both sides, that is total variation distance >=
 * STATE_CHANGE_TVD. Otherwise (or with no `minSamples`) only distributions that share no fingerprint differ.
 */
export function distributionChanged(before: StateCounts, after: StateCounts, minSamples?: number): boolean {
  const nBefore = total(before),
    nAfter = total(after);
  if (nBefore === 0 || nAfter === 0) return false;
  const floor = minSamples === undefined ? Infinity : Math.max(minSamples, STATE_FREQUENCY_MIN_SAMPLES);
  const enough = nBefore >= floor && nAfter >= floor;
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
 * When it differs, `after` should hold counts made with that list, so both sides ignore the same paths.
 */
export function compareStates(
  before: StateEvidence | undefined,
  after: StateEvidence | undefined,
  options: { minSamples?: number; ignore: { before?: StateIgnore; after?: StateIgnore } },
): StateComparison {
  if (!before || !after?.stateCounts) return { stateChanged: false, stateIgnoreChanged: false };
  const stateIgnoreChanged = before.stateCounts !== undefined && stateIgnoreDiffers(options.ignore.before, options.ignore.after);
  if (before.stateCounts)
    return { stateChanged: distributionChanged(before.stateCounts, after.stateCounts, options.minSamples), stateIgnoreChanged };
  // Version 3 only stored which states appeared: keep 0.7.0's set rule.
  const was = [...(before.states ?? [])].sort(),
    now = Object.keys(after.stateCounts).sort();
  return { stateChanged: was.length > 0 && now.length > 0 && !isDeepStrictEqual(was, now), stateIgnoreChanged };
}

/** Whether a version 4 baseline's stored list differs from the current one. Undefined `before` means an older baseline. */
export function stateIgnoreDiffers(before: StateIgnore | undefined, after: StateIgnore | undefined): boolean {
  return before !== undefined && !isDeepStrictEqual(normalizeStateIgnore(before), normalizeStateIgnore(after));
}
