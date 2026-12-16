# Known issues

Trade-offs and limits we know about and have chosen to live with for now. Each entry says what happens, why, and what would change it.

## Baselines don't notice a change to an appeals judge

**What happens:** [Baselines](https://brianrhenderson.github.io/circuit-cli/guide/ci) record a fingerprint of the evaluator behind each model-graded finding. When a run's evaluators differ from the baseline's, pass-rate and critical-violation checks become inconclusive (`evaluator_changed`). An appealed finding is fingerprinted under its **first** judge (its provider, model and judge hash), not the appeals judge. So if you change only the appeals judge, such as switching its model, the comparison doesn't flag it, even though final verdicts can shift.

**Why:** Appeals are sampled. With a rate below 1, or with the default that only appeals inconclusive verdicts, which findings get appealed varies from run to run. If appealed findings were fingerprinted under the appeals judge, the set of evaluators would change between runs of the same unchanged suite, and baseline checks would keep reporting `evaluator_changed` for nothing.

**Workaround:** After changing an appeals judge, save a new baseline, or compare overturn rates (`evaluator.appeals` in the JSON report) before and after.

**What would fix it:** A stable identity for the appeals judge that's known whether or not an appeal ran, such as provider and model fields on evaluators, folded into the judge's hash at definition time.
