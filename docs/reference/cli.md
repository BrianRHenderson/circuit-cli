---
description: Every circuit command and flag.
---

# CLI

```sh
circuit <command> [files] [options]
```

Run it with `npx circuit`, or from a `package.json` script:

```json
{
  "scripts": {
    "test:agents": "circuit test",
    "test:agents:watch": "circuit test --watch"
  }
}
```

## Commands

### `circuit test`

Runs tests. This is the default when no command is given.

```sh
npx circuit test
npx circuit test tests/refunds.circuit.test.ts
npx circuit test -t "refund" --trials 10
```

### `circuit list`

Lists the tests that would run, without running them.

```sh
npx circuit list -t refund
npx circuit list --reporter json
```

With `--reporter json`, prints an array of `{ "file", "name" }` objects, each field redacted. An empty selection exits with `2`.

### `circuit inspect <file>`

Prints the redacted records in a JSON or JSONL file.

```sh
npx circuit inspect .circuit/4f0c….json
```

### `circuit replay <file|directory> --check <module>`

Runs a check module against saved records. Pass a file, or a directory to replay every JSON and JSONL artifact under it. See [Replay](/guide/replay).

```sh
npx circuit replay .circuit/4f0c….json --check checks/policy.mjs
npx circuit replay .circuit --check checks/policy.mjs --reporter json
```

| Flag | Description |
| --- | --- |
| `--check <module>` | **Required.** An ES module whose default export checks one record |
| `--reporter json` | Print a single JSON envelope with every result, verdict counts and the exit code. `json` is the only accepted value. |

### `circuit diff <left> <right>`

Compares two single-execution artifacts and prints a JSON verdict with findings. See [Comparing two traces](/guide/replay#comparing-two-traces).

```sh
npx circuit diff .circuit/before.json .circuit/after.json
```

Exits `0` when the traces are equivalent, `1` for a confirmed change, `3` when the evidence can't decide, and `2` for invalid artifacts.

### `circuit generate --judge <name>`

Writes good and bad variants of real outputs as unreviewed cases in the judge's case file, using the generator model from `generator` in `circuit.config.ts` or `--generator`. There is no default model. Never runs during `circuit test`. See [Generating cases](/guide/judge-tests#generating-cases).

```sh
npx circuit generate --judge refund-tone --from recordings/ --variants 5
npx circuit generate --judge refund-tone --generator claude:<model id> --max-calls 20
```

| Flag | Description |
| --- | --- |
| `--judge <name>` | **Required.** The judge, found by [discovery](/guide/judges#how-the-cli-finds-judges) |
| `--from <path>` | Seed records (file or directory) or a case file. Default: the reviewed cases in the judge's case file. |
| `--variants <n>` | Variants per seed and criterion. Default `3`. |
| `--criterion <key>` | Only this rubric entry. Repeatable. |
| `--out <path>` | Case file. Default `judges/<name>/cases.jsonl`. |
| `--generator <provider>:<model>` | Overrides `generator` for this run. The provider ignores case and accepts aliases. |
| `--max-calls <n>` | Refuse to start above this many generator calls. `0` prints the plan and exits `0`. |

### `circuit compare <left.json> <right.json>`

Compare two version 1 JSON test reports offline. Circuit does not load project configuration or call a provider. The default reporter is `terminal`. Use `--reporter json` for machine-readable results.

```sh
npx circuit compare before.json after.json --reporter json
```

Circuit checks stable case IDs, input fingerprints and fixture hashes separately from model identity. Missing or redacted inputs leave the match uncertain. The report flags unmatched cases and known changes in trial counts, judges, rubrics and configuration. It shows pass counts, denominators, errors, median times, percentage-point changes and available trial artifact paths. Agent summaries group by adapter.

Each agent summary keeps the raw totals for each report (`before`, `after` and `rawPassRateChangePoints`, weighted by trial). Those move when cases are added or removed, so the headline change, `passRateChangePoints`, uses only shared comparable cases (`comparable` in JSON):

- **Included:** cases with a stable ID in both reports, the same single adapter on both sides, matching known inputs and fixture (two tests without a fixture match), unchanged judges and rubrics (two tests without a judge match), and a complete pass count. The model may differ. Configuration differences appear in `cases[].changes.config` and do not exclude a case. Trial counts may differ because each case has equal weight.
- **Excluded:** configuration-blocked cases, added (`addedCases`) and removed (`removedCases`) cases, and shared cases whose identity, inputs, fixture, judge, rubric or adapter changed or can't be confirmed (`excludedCases`). They stay listed per case.
- **Weighting:** each comparable case counts once on each side. `comparable.before` and `comparable.after` are the mean of per-case pass rates (`passed / planned`), so changing a case's trial count doesn't move the change. Errors and inconclusive trials count as not passed, as in the raw totals.
- **No comparable cases:** the change is `null` (`unavailable` in the terminal), never 0.

Each case's `passRateChangePoints` is the raw difference whenever both rates are available, even if the case is excluded from the agent comparison. Cases with no recorded adapter or multiple adapters have separate summaries with `id: null` and `group` set to `unknown` or `multiple`.

Judge identity uses the first evaluator when an appeal was sampled, as baselines do, so an appeal in only one report doesn't show as a judge change. Cases whose inputs or fixture changed or are unknown print a `changed test conditions` block that lists the agent input and the fixture separately. The exit code stays 0 whatever changed.

### `circuit review --judge <name>`

Use `--blind` for an independent decision before revealing the proposal. Use `--ambiguous` to select unresolved ambiguous cases. The flags can be combined. The first blind decision is kept in `firstReviewDecision` when a case is later resolved.

By default, Circuit shows each unreviewed case in the judge's case file and takes `a` (accept), `f` (flip pass and fail), `s` (skip), `d` (delete) or `q` (quit and save). `--cases <path>` reviews another file. Answers can be piped on stdin. `circuit review --help` lists the keys. See [Reviewing cases](/guide/judge-tests#reviewing-cases).

### `circuit init [--yes]`

Creates a starter `circuit.config.ts` that includes `**/*.circuit.test.*` files. When any config file already exists, it leaves it as it is and says if it sets no `include` (a commented-out `include` doesn't count). If the folder has a `.gitignore`, `init` adds `.circuit/`, where Circuit saves evidence, unless it's already listed.

For a simple Vitest script, `init` previews the change and asks before adding `--exclude "**/*.circuit.test.*"`. It keeps narrower exclusions and recognizes the full pattern before the argument separator. Use `--yes` to apply eligible changes without prompting. Otherwise, noninteractive sessions and CI only print suggestions. Set `CI=false` or `CI=0` to allow an interactive prompt.

Edit compound commands, shell comments, ambiguous quoting and scripts with `--` manually. Put the exclusion on the Vitest command before `--`.

Circuit preserves the surrounding manifest text and skips a script that changed during the prompt. Before each replacement attempt it checks the destination and file contents again. If they changed, review the file and rerun `init`. Avoid editing the manifest concurrently because another write can still land between the last check and the rename.

At a workspace root (npm, Yarn or Bun `workspaces`, or `pnpm-workspace.yaml`), `init` checks every package and asks once for all of them. Inside a workspace package, it covers that package only. It also points out package-level `vitest.config` files, which a run from the root uses only when the root Vitest config lists the packages in `projects` (see [In a workspace](/guide/quickstart#in-a-workspace)), and a root that doesn't have `circuit-cli` installed. See [Next to an existing Vitest suite](/guide/quickstart#next-to-an-existing-vitest-suite).

Circuit looks for `circuit.config.ts`, `.mts`, `.js` and `.mjs`, in that order. The config loads in both ES module and CommonJS packages.

### `circuit help`

Prints a usage summary. `circuit help <command>`, or `--help` after `init`, `test`, `compare`, `generate` or `review`, lists that command's options.

## Options

These apply to `test` and `list`. CLI flags take precedence over every config layer.

| Flag | Config key | Description |
| --- | --- | --- |
| `-t <pattern>` | | Only tests whose name matches the pattern |
| `--watch` | | Re-run on file changes. Press `q` or Ctrl+C to stop. |
| `--project <name>` | | Run one Vitest project |
| `--mode <mock\|live>` | `mode` | Dependency mode |
| `--trials <n>` | `trials` | Trials per test |
| `--min-pass-rate <0-1>` | `minPassRate` | Required pass rate |
| `--timeout <ms>` | `timeout` | Per-execution timeout |
| `--concurrency <n>` | `concurrency` | Trials of one test at once |
| `--file-concurrency <n>` | `fileConcurrency` | Test files at once. `1` runs files one after another. |
| `--retries <n>` | `retries` | Retries for infrastructure errors |
| `--reporter <list>` | `reporters` | Comma-separated: `terminal`, `json`, `junit` |
| `--outputFile <path>` | | Write the machine reporter's output to a file. Also `--output-file`. |
| `--save-baseline <name>` | | Save this run as a [baseline](/guide/ci#baselines). Stops before the run if the name already exists. |
| `--update-baseline` | | With `--save-baseline`, replace the baseline if it exists. Not with `--rerun`. |
| `--compare <name>` | | Compare with a saved baseline. Stops before the run if it's missing. Required when `baselineChecks` is configured. |
| `--rerun <report.json>` | | Rerun the failed cases from an earlier JSON report. `test` only, not with `--watch`. See [Rerunning failures](/guide/ci#rerunning-failures). |
| `--include-errors` | | With `--rerun`, also select cases whose verdict was `error` |
| `--include-inconclusive` | | With `--rerun`, also select inconclusive cases |
| `--allow-fallback-ids` | | With `--rerun`, match Vitest fallback IDs against current task IDs, with a warning |
| `--circuit-config <path>` | | Load config from this file instead of `circuit.config.ts` |
| `--env-file <path>` | | Load environment variables from a dotenv file before the config and tests load. Variables already set win. Any command. |
| `--verbose` | | Terminal reporter: print every count, both confidence intervals, metrics for one-trial tests and evidence paths for passing trials. Without it, a one-trial pass is one line. |

Other Vitest CLI options are passed through to Vitest. Run `circuit test --help --vitest` to list them. It prints the help of the Vitest that Circuit runs, which may not be on your `PATH`.

Circuit prints the names of the options it passes on, such as `Passed to Vitest: --project`, on stderr. Vitest ignores options it doesn't know. An option that looks like a mistyped Circuit option, such as `--trails`, stops the command with exit `2` and a suggestion. So does a Circuit option given twice. Options after `--` are checked too, because Circuit reads its own options there. They are left out of the `Passed to Vitest` line, since Vitest ignores them.

## Reporters

| Reporter | Output |
| --- | --- |
| `terminal` | Verdict, location, pass counts, metrics, failed requirements, relevant events and artifact paths for each test, plus a line for each test setting a CLI flag replaced. Metrics the adapter can't observe are left out; `?` marks one that should have been observable but wasn't. |
| `json` | The full run report: every case, trial and attempt, findings, metrics, confidence intervals, dataset selection manifests, run-budget spending, rerun selection, any baseline comparison, and `cliOverrides` for test settings a CLI flag replaced |
| `junit` | JUnit XML. Inconclusive tests are `<skipped type="inconclusive">`; trial details go in `<system-out>`. |

`--outputFile` requires exactly one of `json` or `junit`. `terminal` can be combined with it:

```sh
npx circuit test --reporter terminal,junit --outputFile reports/circuit.xml
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Everything passed |
| `1` | An assertion failed, or the agent threw, timed out or exhausted its budget |
| `2` | Infrastructure, evidence, configuration or harness error, including an empty test selection, or a failed `compare`, `generate` or `review` |
| `3` | At least one result was inconclusive |

With mixed results, the code with the highest precedence wins: `2`, then `1`, then `3`, then `0`. `circuit replay` and `circuit diff` use the same codes.
