# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## Older versions of Circuit can't read newer files

**What:** a Circuit version reads baselines in its own format only. Records written by a newer version can fail in an older one with an unknown-field error.
**Why:** files are read strictly, so a missing or misspelled field never passes unnoticed.
**Workaround:** save the baseline again after an upgrade. Read records with the same or a later version than the one that wrote them.
**Fix:** none planned. Baselines stay outside the [compatibility of 1.x](docs/guide/compatibility.md).
