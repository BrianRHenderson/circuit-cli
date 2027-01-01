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

With `--reporter json`, prints an array of `{ "file", "name" }` objects, each field redacted. When there is no test to run, or a test file can't be loaded, `circuit list` exits with `2` and says why on stderr. The tests that it did find are still on stdout.

### `circuit inspect <file>`

Prints the redacted records in a JSON or JSONL file.

```sh
npx circuit inspect .circuit/runs/4f0c….json
```

### `circuit replay <file|directory> --check <module>`

Runs a check module against saved records. Pass a file, or a directory to replay every JSON and JSONL artifact under it. See [Replay](/guide/replay).

```sh
npx circuit replay .circuit/runs/4f0c….json --check checks/policy.mjs
npx circuit replay .circuit --check checks/policy.mjs --reporter json
```

| Flag | Description |
| --- | --- |
| `--check <module>` | **Required.** An ES module whose default export checks one record |
| `--reporter json` | Print a single JSON envelope with every result, verdict counts and the exit code. `json` is the only accepted value. |

### `circuit diff <left> <right>`

Compares two single-execution artifacts and prints a JSON verdict with findings. See [Comparing two traces](/guide/replay#comparing-two-traces).

```sh
npx circuit diff .circuit/runs/before.json .circuit/runs/after.json
```

Exits `0` when the traces are equivalent, `1` for a confirmed change, `3` when the evidence can't decide, and `2` for invalid artifacts.

### `circuit report <report.json> [<later.json>] --out <page.html>`

Writes saved [JSON reports](#the-json-report) as one HTML page. See [Reading a report in a browser](/guide/ci#reading-a-report-in-a-browser).

```sh
npx circuit report run.json --out run.html                 # one run
npx circuit report before.json after.json --out change.html  # two runs, compared in this order
npx circuit report reports --out history.html              # every .json file in a folder
```

| Flag | Description |
| --- | --- |
| `--out <path>` | **Required.** The HTML file. It replaces a file that is there, but never one of the reports. For a folder of reports, it can't end in `.json`. Missing folders are created. |
| `--experiment <names>` | What changed on purpose, such as `requestedModel,promptHash`. Without it, tests where that differs aren't compared. The names are those of [`pairReports`](/guide/ci#declaring-the-experiment). Only for two reports or a folder. |

Two reports, a folder and `--experiment` are [experimental](/guide/compatibility#experimental).

A folder is read without its subfolders, and every `.json` file in it has to be a report. Exits `0` when the page is written, also when tests in a report failed, and `2` when a report can't be read or the page can't be written. It doesn't load your config.

### `circuit init`

Creates a starter `circuit.config.ts` that includes `**/*.circuit.test.*` files. When any config file already exists, `init` leaves it as it is. If the folder has a `.gitignore`, `init` adds `.circuit/`, where Circuit saves evidence, unless it's already listed.

It also prints the `--exclude "**/*.circuit.test.*"` that a script with plain `vitest` needs, so that Vitest doesn't load Circuit's files. It doesn't change `package.json`. See [Next to an existing Vitest suite](/guide/quickstart#next-to-an-existing-vitest-suite), also for workspaces.

Circuit looks for `circuit.config.ts`, `.mts`, `.js` and `.mjs`, in that order. The config loads in both ES module and CommonJS packages.

### `circuit help`

Prints a usage summary. `circuit help <command>`, or `--help` after any command, lists that command's options.

### Removed commands

These commands exit with `2` and print what to do instead:

| Command | Removed in | Instead |
| --- | --- | --- |
| `circuit generate` | 0.24.0 | [Draft cases with a model](/guide/judge-tests#drafting-cases-with-a-model) and save them in the case file, unreviewed |
| `circuit review` | 0.25.0 | [Review the case file](/guide/judge-tests#reviewing-cases) in an editor |
| `circuit compare` | 0.31.0 | Save and compare [baselines](/guide/ci#baselines) in future runs. For two report files that you already have, use [`circuit report`](/guide/ci#comparing-two-runs). |

## Options

These apply to `test` and `list`, and `--env-file` and `--circuit-config` also to `inspect`, `replay` and `diff`. Those three, `report` and `init` refuse any option that isn't theirs. CLI flags take precedence over every config layer.

| Flag | Config key | Description |
| --- | --- | --- |
| `-t <pattern>` | | Only tests whose name matches the pattern, a regular expression. Capitals count, and a pattern that no name matches is an error |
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
| `--output <format=path>` | | Write a `json` or `junit` report to a file, besides what is printed. Repeat it for both formats. |
| `--outputFile <path>` | | Write the one machine report in `--reporter` to a file. Also `--output-file`. |
| `--save-baseline <name>` | | Save this run as a [baseline](/guide/ci#baselines). Stops before the run if the name already exists. |
| `--update-baseline` | | With `--save-baseline`, replace the baseline if it exists. Not with `--rerun`. |
| `--compare <name>` | | Compare with a saved baseline. Stops before the run if it's missing. Required when `baselineChecks` is configured, unless the run saves a baseline. |
| `--rerun <report.json>` | | Rerun the failed cases from an earlier JSON report. `test` only, not with `--watch`. See [Rerunning failures](/guide/ci#rerunning-failures). |
| `--include-errors` | | With `--rerun`, also select cases whose verdict was `error` |
| `--include-inconclusive` | | With `--rerun`, also select inconclusive cases |
| `--allow-fallback-ids` | | With `--rerun`, match Vitest fallback IDs against current task IDs, with a warning |
| `--circuit-config <path>` | | Load config from this file instead of `circuit.config.ts` |
| `--env-file <path>` | | Load environment variables from a dotenv file before the config and tests load. Variables already set win. Node reads this option too: for a file that is missing, it stops with `node: <file>: not found` and exit code `9` before Circuit starts. |
| `--verbose` | | Terminal reporter: print every count, metrics for one-trial tests and evidence paths for passing trials. Without it, a one-trial pass is one line, and tests that `-t` left out are counted on one line. |

Other Vitest CLI options are passed through to Vitest. Run `circuit test --help --vitest` to list them. It prints the help of the Vitest that Circuit runs, which may not be on your `PATH`.

Circuit prints the names of the options it passes on, such as `Passed to Vitest: --project`, on stderr. Vitest ignores options it doesn't know. An option that looks like a mistyped Circuit option, such as `--trails`, stops the command with exit `2` and a suggestion. So does a Circuit option given twice. Options after `--` are checked too, because Circuit reads its own options there. They are left out of the `Passed to Vitest` line, since Vitest ignores them.

## Reporters

| Reporter | Output |
| --- | --- |
| `terminal` | Verdict, location, pass counts, metrics, failed requirements, relevant events and artifact paths for each test, plus a line for each test setting a CLI flag replaced. Tests that `-t` left out are one line together. A test that the file itself skips keeps its own, and so does one that isn't a Circuit test, because Vitest doesn't say why it was skipped. Metrics the adapter can't observe are left out; `?` marks one that should have been observable but wasn't. |
| `json` | The full run report: every case, trial and attempt, findings, metrics, a confidence interval, run-budget spending, rerun selection, any baseline comparison, and `cliOverrides` for test settings a CLI flag replaced. On one line; see [the JSON report](#the-json-report) |
| `junit` | JUnit XML with the time of each test. Inconclusive tests are `<skipped type="inconclusive">`. `<system-out>` has the text that the terminal shows for the test, with the paths of its evidence files. |

`--reporter` chooses what is printed. Use `--output` to write reports to files in the same run. A format with a file isn't printed too. Each report needs its own file. A file that can't be written is named on stderr, and the command exits with `2` once the other reports are written:

```sh
npx circuit test --output json=reports/circuit.json --output junit=reports/circuit.xml
```

### The JSON report

`version` is `2`, `startedAt` is when the run started, in UTC, and `durationMs` is the time of the whole run. With `--watch`, each run has its own. A report of a `--rerun` that was refused has neither. Each entry of `cases` has the test's `id`, `name`, `location`, `verdict`, `durationMs` and, for a Circuit test, its `report`. In `report.trials`, every trial has its final `verdict`, `error`, [`mismatch`](/guide/ci#reading-a-report-in-a-script) and `artifacts`, and a list of `attempts`. The [records](/guide/execution-records), the findings and the [model calls without a reply](/guide/ci#reading-a-report-in-a-script) are in the attempts. A trial has more than one attempt only after a [retry](/guide/trials#retries), and the last one decides:

```sh
npx circuit test --output json=report.json
jq '.cases[].report.trials[]?.attempts[-1].records[].output' report.json
```

Pipe the file through `jq .` to read it.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Everything passed |
| `1` | An assertion failed, or the agent threw, timed out or exhausted its budget |
| `2` | Infrastructure, evidence, configuration or harness error, including an empty test selection |
| `3` | At least one result was inconclusive |

With mixed results, the code with the highest precedence wins: `2`, then `1`, then `3`, then `0`. `circuit replay` and `circuit diff` use the same codes.
