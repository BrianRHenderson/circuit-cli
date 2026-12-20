# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## Baselines don't notice a change to an appeals judge

**What happens:** [Baselines](https://brianrhenderson.github.io/circuit-cli/guide/ci) record a fingerprint of the evaluator behind each model-graded finding. When a run's evaluators differ from the baseline's, pass-rate and critical-violation checks become inconclusive (`evaluator_changed`). An appealed finding is fingerprinted under its **first** judge (its provider, model and judge hash), not the appeals judge. So if you change only the appeals judge, such as switching its model, the comparison doesn't flag it, even though final verdicts can shift.

**Why:** Appeals are sampled. With a rate below 1, or with the default that only appeals inconclusive verdicts, which findings get appealed varies from run to run. If appealed findings were fingerprinted under the appeals judge, the set of evaluators would change between runs of the same unchanged suite, and baseline checks would keep reporting `evaluator_changed` for nothing.

**Workaround:** After changing an appeals judge, save a new baseline, or compare overturn rates (`evaluator.appeals` in the JSON report) before and after.

**What would fix it:** A stable identity for the appeals judge that's known whether or not an appeal ran, such as provider and model fields on evaluators, folded into the judge's hash at definition time.

## State isn't in reports, trace diffs or baselines

**What happens:** Values read by `run`'s [`state` option](https://brianrhenderson.github.io/circuit-cli/guide/fixtures#checking-the-record-not-just-the-trace) are on the record and in saved artifacts, but the terminal and JSON reports don't show them, and trace diffs and baselines ignore them. A baseline won't flag a change in what the agent wrote.

**Why:** State is new in 0.6.0, and how to diff arbitrary user data (ordering, volatile fields such as timestamps and IDs) hasn't been worked out.

**Workaround:** Assert on state directly with `toHaveState`, or with a judge criterion.

**What would fix it:** A state section in reports and a state-aware trace diff with a way to ignore volatile fields.

## Records with state can't be read by Circuit 0.5.x

**What happens:** A record saved with `state` fails to load in Circuit 0.5.x or older ("Invalid execution artifact"). Records without state load in every version.

**Why:** The record schema is strict, and `state` was added as an optional field without bumping `schemaVersion`, so records without state stay byte-for-byte compatible.

**Workaround:** Read state-bearing artifacts with 0.6.0 or later.

**What would fix it:** A `schemaVersion` bump for records with state, so older versions give a clear "unsupported version" error instead.

## Workspace packages' own Vitest configs don't apply to Circuit runs from the root

**What happens:** Run from a workspace root, `circuit test` finds `*.circuit.test.*` files in every package but loads only the root's Vitest config. A package's own `vitest.config.*` (aliases, setup files, environment) doesn't apply to its Circuit tests. `circuit init` at the root lists those package configs so this isn't a surprise.

**Why:** Circuit starts one Vitest run with its own settings. How Circuit's `include` should combine with a root Vitest `projects` config, which is Vitest's way to give each package its own settings, hasn't been worked out yet.

**Workaround:** Run `circuit init` and `circuit test` inside the package whose config matters, or move the settings Circuit tests need into the root config.

**What would fix it:** Support for Vitest `projects`, so each package's Circuit tests run under that package's config.
