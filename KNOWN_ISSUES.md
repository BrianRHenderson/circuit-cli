# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## `stateChanged` sees only large or complete shifts in state

**What:** with at least `minSamples` executions, `stateChanged` warns only when state frequencies move by a total variation distance of 0.5 or more; below `minSamples`, or without `baselineChecks`, only when no state is shared. A new state in, say, 30% of trials doesn't warn. Sampling alone can still cross the threshold at small trial counts. For a state split 50/50 on both sides with nothing changed, a case warns about 22% of runs at 3 executions, 29% at 4 (worse than 3) and 11% at 5, and about 4% at 10 and 0.2% at 20; that adds up across cases. The old set rule warned about 41% at 3.
**Why:** a fixed, conservative threshold keeps the warning from flapping on agents whose state varies between trials.
**Workaround:** use 10 or more executions (about 4%) for cases whose state matters, raising `trials` and `minSamples`, and use assertions on state for outcomes that must always hold.
**Fix:** none planned; a configurable threshold or a statistical test would be revisited if users need finer detection (see `docs/decisions.md`).

## Version 3 baselines keep the 0.7.0 state behaviour

**What:** a version 3 baseline stores only the distinct set of states and no `state.ignore` list, so `stateChanged` still uses the set rule (flapping when state varies between trials) and editing `state.ignore` is not detected.
**Why:** the frequencies and the saved ignore list can't be recovered from a version 3 file.
**Workaround:** save a new baseline.
**Fix:** none needed once baselines are re-saved.

## Circuit 0.7.0 and older can't read newer baselines or some records

**What:** 0.7.0 and older reject version 4 baselines (0.6.0 and older also reject version 3), and reject version 2 records that carry the new token breakdown or `dispatched: false` with an unknown-field error.
**Why:** older readers use strict schemas; only records with state get the version 3 bump that gives a clear error.
**Workaround:** compare and read output with the same or a later Circuit version than the one that wrote it.
**Fix:** none planned; upgrade readers along with the CLI.
