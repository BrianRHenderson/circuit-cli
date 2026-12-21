# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## `stateChanged` sees only large or complete shifts in state

**What:** with at least `minSamples` executions, `stateChanged` warns only when state frequencies move by a total variation distance of 0.5 or more; below `minSamples`, or without `baselineChecks`, only when no state is shared. A new state in, say, 30% of trials doesn't warn. With small `minSamples` (2 or 3), sampling alone can still cross the threshold now and then.
**Why:** a fixed, conservative threshold keeps the warning from flapping on agents whose state varies between trials.
**Workaround:** raise `trials` and `minSamples` for cases whose state matters, and use assertions on state for outcomes that must always hold.
**Fix:** none planned; a configurable threshold or a statistical test would be revisited if users need finer detection (see `docs/decisions.md`).

## Circuit 0.7.0 and older can't read newer baselines or some records

**What:** 0.7.0 and older reject version 4 baselines (0.6.0 and older also reject version 3), and reject version 2 records that carry the new token breakdown or `dispatched: false` with an unknown-field error.
**Why:** older readers use strict schemas; only records with state get the version 3 bump that gives a clear error.
**Workaround:** compare and read output with the same or a later Circuit version than the one that wrote it.
**Fix:** none planned; upgrade readers along with the CLI.
