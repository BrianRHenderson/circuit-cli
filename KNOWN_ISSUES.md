# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## Circuit 0.7.0 and older can't read newer baselines or some records

**What:** 0.7.0 and older reject version 4 baselines (0.6.0 and older also reject version 3), and reject version 2 records that carry the new token breakdown or `dispatched: false` with an unknown-field error.
**Why:** older readers use strict schemas; only records with state get the version 3 bump that gives a clear error.
**Workaround:** compare and read output with the same or a later Circuit version than the one that wrote it.
**Fix:** none planned; upgrade readers along with the CLI.
