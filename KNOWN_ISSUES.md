# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## `stateChanged` sees only large or complete shifts in state

With at least `minSamples` (and at least 3) executions containing state in both runs, Circuit warns at a total variation distance of 0.5 or more. A shift from 0% to 30% alone won't trigger a warning. Below that sample count or without `baselineChecks`, only runs with no shared state warn, and both must have state.

Sampling can also produce false alarms. Suppose each execution independently leaves one of two equally likely states, with the same number of executions in both runs. When the frequency rule applies, the chance of a warning per case is about 22% at 3 executions, 29% at 4, 11% at 5, 4% at 10 and 0.2% at 20. The frequency rule never applies below 3 executions, because at 1 or 2 it would warn 50% and 62.5% of the time, the same as the old distinct-set rule; the shared-state fallback used there warns 12.5% of the time at 2.

Use more executions for cases whose state matters and explicit assertions for outcomes that must always hold. See [the threshold decision](docs/decisions.md) for the trade-offs.

## After an ignore-list edit, state is compared with the old list

When the saved version 4 `state.ignore` list differs from the current one, Circuit counts the current run's state again with the saved list, so both sides ignore the same paths. A field you just added to the list still counts in that comparison, so the noise you meant to remove can still warn once. Save a new baseline after reviewing the comparison.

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
