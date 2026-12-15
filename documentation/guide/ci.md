---
description: Run Circuit in CI, save baselines and fail builds on regressions.
---

# CI and baselines

Circuit is built to run in CI. It's offline by default, exits with meaningful codes, writes JUnit and JSON, and can compare each run against a saved **baseline** to catch regressions in pass rate, latency and cost.

## Running in CI

```yaml [.github/workflows/agents.yml]
name: Agent tests
on: [push, pull_request]

jobs:
  circuit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npx circuit test --reporter terminal,junit --outputFile reports/circuit.xml
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: circuit-report
          path: |
            reports/
            .circuit/
```

Uploading `.circuit/` keeps the redacted records of failing trials, which you can [replay](/guide/replay) locally.

::: tip Exit codes
`0` pass, `1` assertion failure, `2` error, `3` inconclusive. Treat `3` as a failure in CI unless you have a reason not to. See [exit codes](/reference/errors#exit-codes).
:::

## Baselines

A baseline is a saved summary of a run, keyed by stable case IDs.

```sh
npx circuit test --save-baseline main
npx circuit test --compare main
```

Baselines are written once per name to `<directory>/baselines/` (default `.circuit/baselines/`). Names use ASCII letters, digits, underscores and hyphens.

A comparison reports, per case:

- added and missing cases
- changed fixture fingerprints
- sample size and pass rate
- median and P95 latency
- model calls and cost
- critical violations
- configuration and evaluator differences

Duplicate case IDs in either run make the comparison fail. Without `baselineChecks`, comparisons are **observational**: they report but don't change the exit code.

::: info Stable identities
Comparisons match cases by ID. Use [`test.each`](/guide/datasets) with rows that have `id` fields, or set `caseId` and `fixture` on individual tests, so renames and edits don't break history.
:::

## Regression checks

To fail the build on regressions:

**1. Save a baseline** with no `baselineChecks` configured:

```sh
npx circuit test --save-baseline main
```

**2. Configure the rules:**

```ts [circuit.config.ts]
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  baselineChecks: {
    minSamples: 5,
    maxPassRateDrop: 0.02,     // absolute: two percentage points
    maxMedianIncreaseMs: 50,
    maxP95IncreaseMs: 100,
    maxCostIncrease: 0.1,      // total execution cost incl. retries, excl. evaluator cost
    maxModelCallsIncrease: 2,  // total across trials and retries
    maxCriticalIncrease: 0,
  },
});
```

**3. Compare in CI:**

```sh
npx circuit test --compare main --reporter terminal,json --outputFile reports/circuit.json
```

Once `baselineChecks` is configured, `circuit test` requires `--compare`.

### Rules

| Rule | Fails when |
| --- | --- |
| `minSamples` | **Required.** Not a rule itself: the minimum completed trials both runs need |
| `maxPassRateDrop` | Pass rate falls by more than this fraction |
| `maxMedianIncreaseMs` | Median latency rises by more than this |
| `maxP95IncreaseMs` | P95 latency rises by more than this |
| `maxCostIncrease` | Total execution cost rises by more than this |
| `maxModelCallsIncrease` | Total model calls rise by more than this |
| `maxCriticalIncrease` | Critical violations rise by more than this |

At least one rule besides `minSamples` is required. A change **equal** to its tolerance passes.

### Outcomes

| Situation | Exit code |
| --- | --- |
| Every rule within tolerance | `0` |
| Any rule exceeded | `1` |
| A rule couldn't be compared, and none failed | `3` |
| Infrastructure error | `2`, takes precedence |

A rule is comparable for a case only when:

- both runs have at least `minSamples` completed trials
- the fixtures are known and match
- the metric is fully known in both runs
- for totals, both runs planned the same number of trials

A missing fixture fingerprint, or a baseline saved by an older version (v1), is inconclusive. Save a fresh baseline with explicit `fixture` options or `test.each` rows.

### Changes between runs

- An **agent or configuration** change produces a warning, and the comparison continues.
- An **evaluator** change makes pass-rate and critical-violation checks inconclusive, since the judge itself changed. Latency and cost checks still run.

::: warning Observations, not proof
Different fixtures, settings and sample sizes can move results. Use enough trials for the differences you care about.
:::

## Where to keep baselines

The baseline directory must exist in CI. Either commit `.circuit/baselines/` to the repository, or restore it from a cache or artifact produced on your main branch.
