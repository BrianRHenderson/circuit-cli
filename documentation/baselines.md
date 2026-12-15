# Baselines in CI

[← Documentation home](README.md)

A baseline is a saved summary of a test run. Compare a later run against it to see how pass rates, latency and cost moved, and optionally fail CI on regressions.

## Save and compare

```sh
npx circuit test --save-baseline main     # save once per name
npx circuit test --compare main           # compare a later run
```

Baselines live under `<directory>/baselines` (default `.circuit/baselines`). Names may use ASCII letters, digits, underscores and hyphens, and each name is saved only once.

A comparison shows added and missing cases, changed fixture fingerprints, sample size, pass rate, median and P95 latency, model calls, cost, critical violations, and configuration and evaluator differences. Duplicate case IDs in either run make the comparison fail.

Without `baselineChecks`, comparisons are observational: they report but don't change the exit code. Different fixtures, settings and sample sizes can change results, so read them as observations.

## Enforcing regression checks

1. Save a baseline with checks **disabled**:

   ```sh
   npx circuit test --save-baseline main
   ```

2. Add rules to `circuit.config.ts`:

   ```ts
   import { defineConfig } from 'circuit-cli/config';

   export default defineConfig({
     baselineChecks: {
       minSamples: 5,
       maxPassRateDrop: 0.02, // absolute fraction: two percentage points
       maxMedianIncreaseMs: 50,
       maxP95IncreaseMs: 100,
       maxCostIncrease: 0.1, // total execution cost incl. retries; excludes evaluator cost
       maxModelCallsIncrease: 2, // total across trials and retries
       maxCriticalIncrease: 0,
     },
   });
   ```

3. Compare in CI:

   ```sh
   npx circuit test --compare main --reporter terminal,json --outputFile reports/circuit.json
   ```

`minSamples` is required, along with at least one rule. Once `baselineChecks` is configured, `circuit test` requires `--compare`.

## How checks decide

| Situation                                  | Result                                            |
| ------------------------------------------ | ------------------------------------------------- |
| Change is within or equal to its tolerance | Pass (exit 0)                                     |
| Change exceeds tolerance                   | Fail (exit 1)                                     |
| Not enough evidence to compare             | Inconclusive (exit 3), unless another check fails |
| Infrastructure error                       | Error (exit 2), takes precedence                  |

Rules apply to each stable case ID. A check is comparable only when:

- both runs have at least `minSamples` completed trials,
- fixtures are known and match,
- the metric is fully known in both runs, and
- for totals, both runs planned the same number of trials.

A missing fixture fingerprint or an older v1 baseline is inconclusive. Save a fresh baseline with explicit `fixture` options or `test.each` rows to fix it.

An agent or configuration change produces a warning and the comparison continues. An evaluator change makes the pass-rate and critical-violation checks inconclusive, while latency and execution-cost checks still run.

## Example GitHub Actions job

```yaml
- run: npm ci
- run: npx circuit test --compare main --reporter terminal,junit --outputFile reports/circuit.xml
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: circuit-report
    path: |
      reports/
      .circuit/
```

The baseline directory must be available in CI, for example committed to the repository or restored from a cache.
