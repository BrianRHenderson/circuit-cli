# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## Editing `state.ignore` flags every case with state

**What:** after `state.ignore` changes, the next baseline comparison warns `stateChanged` on every case that has state, with no `configChanged` hint.
**Why:** baselines store fingerprints of state after the ignore list is applied, but not the list itself.
**Workaround:** save a new baseline right after editing `state.ignore`.
**Fix:** store the ignore list in the baseline and compare it before the fingerprints.

## `stateChanged` can warn when a case's state varies between trials

**What:** a case whose agent leaves a different state in only some trials can warn `stateChanged` from one run to the next with no code change.
**Why:** the check compares the set of distinct state fingerprints across a case's trials, and which states show up depends on sampling.
**Workaround:** look at the trials before treating a lone warning as a regression, or list the varying fields in `state.ignore`.
**Fix:** a rule based on how often each state appears, rather than which states appear.

## Circuit 0.6.0 can't read 0.7.0 baselines or some records

**What:** 0.6.0 and older reject version 3 baselines, and reject version 2 records that carry the new token breakdown or `dispatched: false` with an unknown-field error.
**Why:** older readers use strict schemas; only records with state get the version 3 bump that gives a clear error.
**Workaround:** compare and read 0.7.0 output with 0.7.0 or later.
**Fix:** none planned; upgrade readers along with the CLI.
