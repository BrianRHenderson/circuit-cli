# Changelog

## Unreleased

### Changed

- With `artifacts: 'on-failure'` (the default), execution records are kept in memory and written only after a trial's verdict is not `pass`. Passing trials no longer write and then delete files, but a crash mid-trial no longer leaves its records on disk.
- `BudgetLedger` validates budgets with the same schema as config: unknown keys are rejected, and the error now reads `Invalid budget: <details>`.

## [0.1.0-alpha.4](https://www.npmjs.com/package/circuit-cli/v/0.1.0-alpha.4) - 2026-12-13

### Fixed

- Mask configured secrets in nested evidence keys and values before saving records or sending them to evaluators. Reject redaction that would merge distinct keys.
- Preserve execution schema fields and fixed event and response tags when their names overlap configured secrets.
- Reject unsafe execution IDs and reserved Windows device names when deriving artifact filenames.
- Keep `circuit list --reporter json` output valid when file paths or test names contain credentials or escaped characters.
- Reject duplicate case IDs in saved baselines during comparison.

### Performance

- Match overlapping secrets in a single scan per literal, avoiding repeated searches through long, repetitive evidence.
- Index baseline cases by ID so comparison scales linearly with the number of cases.
