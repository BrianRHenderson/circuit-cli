import { isDeepStrictEqual } from 'node:util';
import type { Execution } from './records.js';
import { stateFingerprint, type StateIgnore } from './state-compare.js';

/** How many executions left each state fingerprint, without ignored paths. */
export type StateCounts = Record<string, number>;

export function countStates(records: readonly Execution[], ignore?: StateIgnore): StateCounts {
  const counts: StateCounts = Object.create(null);
  for (const record of records) {
    const id = stateFingerprint(record, ignore);
    if (id) counts[id] = (counts[id] ?? 0) + 1;
  }
  // Sorted keys keep saved baselines stable from run to run.
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/** What a baseline row knows about state: counts (version 4) or only the distinct set (version 3). */
export interface StateEvidence {
  stateCounts?: StateCounts;
  states?: readonly string[];
}

/**
 * The state most executions of a case left: the fingerprint seen in more than half of them.
 * Undefined when there is no state or no majority. A version 3 row only knows the set of states,
 * so it has a typical state only when every execution left the same one.
 */
export function typicalState(row: StateEvidence | undefined): string | undefined {
  if (row?.stateCounts) {
    const entries = Object.entries(row.stateCounts);
    const total = entries.reduce((sum, [, n]) => sum + n, 0);
    return entries.find(([, n]) => n * 2 > total)?.[0];
  }
  return row?.states?.length === 1 ? row.states[0] : undefined;
}

export interface StateDrift {
  /** The typical state differs. False when either side has none, or the ignore list changed. */
  stateChanged: boolean;
  /** The baseline was saved with a different `state.ignore`, so state fingerprints can't be compared. */
  stateIgnoreChanged: boolean;
}

/**
 * Compares the typical state rather than the set of states, so a state that shows up in only
 * some trials doesn't flap the warning from run to run.
 */
export function stateDrift(
  before: StateEvidence | undefined,
  after: StateEvidence | undefined,
  ignore: { before?: StateIgnore; after: StateIgnore },
): StateDrift {
  // Baselines older than version 4 didn't store the list, so a change there can't be detected.
  const stateIgnoreChanged =
    ignore.before !== undefined && !isDeepStrictEqual([...ignore.before].sort(), [...ignore.after].sort());
  const was = typicalState(before),
    now = typicalState(after);
  return {
    stateChanged: !stateIgnoreChanged && was !== undefined && now !== undefined && was !== now,
    stateIgnoreChanged,
  };
}
