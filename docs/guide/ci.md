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
      - run: npx circuit test --output junit=reports/circuit.xml
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: circuit-report
          path: |
            reports/
            .circuit/
```

Uploading `.circuit/` keeps the files that tests [attached](/guide/execution-records#attaching-files) and the redacted records of failing trials, which you can [replay](/guide/replay) locally.

::: tip Exit codes
`0` pass, `1` assertion failure, `2` error, `3` inconclusive. Treat `3` as a failure in CI unless you have a reason not to. See [exit codes](/reference/errors#exit-codes).
:::

## Rerunning failures

When a run fails, rerun only the failed cases from its JSON report instead of the whole suite. This is handy for checking a fix, or for running the failures with more trials to see whether they're flaky.

```sh
npx circuit test -t "refunds" --output json=failures.json
npx circuit test --rerun failures.json --trials 3
```

The first command runs the tests whose name matches `refunds`, and keeps a report besides what it prints. Leave out `-t` to run them all. The second command runs each case that failed in `failures.json`, under the **current** settings: here, three trials each. The report is a selection list, never a source of configuration, so it can't restore old settings or credentials.

| Flag | Adds to the selection |
| --- | --- |
| `--include-errors` | Cases whose verdict was `error` |
| `--include-inconclusive` | Inconclusive cases |
| `--allow-fallback-ids` | Cases recorded with a Vitest fallback ID, matched against the current task ID, with a warning |

A case that ended in an error or stayed inconclusive isn't a failure, so without its flag the rerun leaves it out. Current file, project and `-t` filters still apply. Cases they exclude are reported separately rather than silently dropped.

Once the failures pass, run the whole suite again. A rerun says nothing about the other tests, and a fix for one can break another.

### Safety checks

Before any test runs, Circuit checks every selected case against the current test files. The rerun aborts, with exit code `2`, when a case:

- no longer exists, or matches more than one test
- has a different fixture fingerprint than the one in the report

A case recorded without a fixture fingerprint still runs, with an unverifiable-fixture warning.

Fallback IDs appear when a test failed before Circuit could record its identity. They're rejected by default because Vitest task IDs can change when test order changes.

The JSON output lists the selected IDs and any warnings under `rerun`, and diagnostics also go to stderr. `--rerun` works with `circuit test` only, and not with `--watch`.

## Baselines

A baseline is a saved summary of a run, keyed by stable case IDs. An ID comes from the test's file, its `describe` blocks and its name or `caseId`. The file counts relative to the folder with your Circuit config, or to the working directory without one.

```sh
npx circuit test --save-baseline main
npx circuit test --compare main
```

Baselines are written to `<directory>/baselines/` (default `.circuit/baselines/`). Names use ASCII letters, digits, underscores and hyphens.

Circuit checks both names before any test runs. It stops with exit `2` if the baseline to compare with is missing or unreadable, or if the name to save already exists. To replace a baseline, add `--update-baseline`:

```sh
npx circuit test --save-baseline main --update-baseline
```

You can combine `--compare main` with those two flags. The run is compared with the old baseline, then replaces it.

A file or `-t` filter saves only the tests it selects. `--update-baseline` can't be combined with `--rerun`, which runs only the selected cases.

After the reports, Circuit prints `Saved baseline main (…)` or `Baseline not saved: …` with the reason on stderr. A run that exits `2`, for example because a test errored, is never saved. A run with failing or inconclusive tests is. With `--watch`, only the first run can be saved. A rerun reports only the files that ran again, so if the first run errors or can't be written, restart the command to try again. If the baseline file itself can't be written, `circuit test` exits `2`, while the report keeps the exit code of the tests.

A comparison reports, per case:

- added and missing cases
- changed fixture fingerprints
- sample size and pass rate
- median and P95 latency
- model calls and cost
- critical violations
- configuration and evaluator differences. Only [settings that affect a measurement](/reference/config#settings-that-a-comparison-watches) count as configuration.

The terminal prints what moved, and the JSON report has every value:

```text
Baseline comparison
  refund policy (evals/refunds.circuit.test.ts:8): matched
    pass rate 90.0% to 100.0%, median ms 12.3 to 11.0
    WARNING agent or configuration changed
```

Each case is named by its test and file. `--verbose` adds the case ID.

`matched` means that both runs have the case ID and the same `fixture`. Circuit doesn't compare the input itself, so give a test a `fixture` if you want to see when its input changed.

Duplicate case IDs in the run are an error in the report (exit `2`). Without `baselineChecks`, comparisons are **observational**: they report but don't change the exit code.

::: info Stable identities
Comparisons match cases by ID. Use [`test.each`](/guide/datasets) with rows that have `id` fields, or set `caseId` and `fixture` on individual tests, so renames and edits don't break history.
:::

## Regression checks

To fail the build on regressions:

**1. Save a baseline:**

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
npx circuit test --compare main --output json=reports/circuit.json
```

Set `baselineChecks` in the project config. Circuit rejects it in `suiteTest` or individual test options because the CLI applies the rules to the whole run. Once configured, every `circuit test` needs `--compare`, or `--save-baseline` to record a new baseline without checking it.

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

A missing fixture fingerprint is inconclusive. Save a fresh baseline with explicit `fixture` options or `test.each` rows.

### Changes between runs

- An **agent or configuration** change produces a warning, and the comparison continues.
- An **evaluator** change makes pass-rate and critical-violation checks inconclusive, since the verdicts answer another question. It means another judge, another criterion, another [task](/guide/judges#the-task-under-test), or a check that changed to or from `.not`. Latency and cost checks still run.

The baseline has only a hash of the task, made after [redaction](/guide/redaction). So a change inside a redacted part doesn't show. A [custom matcher](/guide/custom-matchers) that calls `evaluate` itself records no task, so a change to its task doesn't show either.

::: warning Observations, not proof
Different fixtures, settings and sample sizes can move results. Use enough trials for the differences you care about.
:::

### Baselines from another version

A baseline has a format number, and any minor release can change it. [Baselines aren't part of what 1.x keeps](/guide/compatibility#files-from-another-version). `--compare` then stops before the run and says so. Save the baseline again, from a version of your agent that you trust:

```sh
npx circuit test --save-baseline main --update-baseline
```

A baseline doesn't cover the [state](/guide/fixtures#checking-the-record-not-just-the-trace) an agent leaves. Assert it with `toHaveState`, which decides every execution.

## Reading a report in a browser

`circuit report` writes a saved JSON report as one HTML page:

```sh
npx circuit test --output json=reports/circuit.json
npx circuit report reports/circuit.json --out reports/circuit.html
```

The page starts with the result of the run and a table with every test: its verdict, how its trials ended, time, calls, tokens and cost. Below that, each trial that didn't pass has its errors, findings, input, output, state and events, with every attempt. Trials that passed are only counted, so the page stays small.

The file has no scripts and loads nothing, so you can open it offline, keep it as a CI artifact or send it to someone. In the table, `?` is a value that couldn't be measured, and `(partial)` marks the part of it that is known. `-` means that there was nothing to measure, or that the report doesn't have the value.

::: warning Review before sharing
The page shows what is in the report, including tool inputs and outputs. [Redaction](/guide/redaction) was applied when the report was written. The page doesn't add any.
:::

In CI, write the page also when the tests failed. For GitHub Actions:

```yaml
- run: npx circuit test --output json=reports/circuit.json
- if: ${{ !cancelled() }}
  run: npx circuit report reports/circuit.json --out reports/circuit.html
```

### Comparing two runs

::: warning Experimental
The pages for two reports or a folder, and `--experiment`, can change in a minor release. See [Compatibility and upgrades](/guide/compatibility#experimental).
:::

Name two reports, the earlier one first:

```sh
npx circuit report before.json after.json --out change.html
```

A test is only compared when both runs did the same: the same input, rubric, judge, prompt, model and so on. The page says for each test whether it could be compared, and if not, why. Changed settings, another version of the test file or of Circuit, another lockfile or commit don't exclude a test, but the page names them. An edited assertion shows only there, so look at it before you trust a change. A comparable test has the change of each number. For each of its trials that failed in either run, the page has the trial with the same number from both runs, and what differs between the two traces, such as an extra tool call.

When you changed something on purpose, name it. Otherwise the change you want to measure is what keeps the tests from being compared:

```sh
npx circuit report before.json after.json --experiment promptHash --out change.html
```

[Declaring the experiment](#declaring-the-experiment) has the names. When a name would make more tests comparable, the page suggests it.

The pass rate is the mean of the comparable tests, so a test counts once, however many trials it had. A sum such as the cost has no change when another number of trials ran.

### The same scenarios for another model

Tests are paired by their ID, never by a similar title. The ID comes from the file, the `describe` blocks and the title or `caseId`. With `test.each` it's the title as you wrote it, with its placeholders, and the row's `id`. So a title that names the model gives each model tests of its own, and the page has nothing to compare:

```ts [evals/rooms.circuit.test.ts, before]
import { expect, test } from 'circuit-cli';
import { planner } from '../src/planner.js';
import { requests } from '../src/requests.js';

const model = process.env.AGENT_MODEL!;

test(`${model} finds a quiet room`, { mode: 'live' }, async ({ run }) => {
  const record = await run(planner(model), { input: 'A quiet room for two' });
  expect(record.output).toBe('Ash');
});

test.each(requests, { mode: 'live' })(`${model} finds a room for $id`, async ({ request, room }, { run }) => {
  const record = await run(planner(model), { input: request });
  expect(record.output).toBe(room);
});
```

Name the scenario only, and put the model in `metadata.requestedModel`:

```ts [evals/rooms.circuit.test.ts, after]
import { expect, test } from 'circuit-cli';
import { planner } from '../src/planner.js';
import { requests } from '../src/requests.js';

const model = process.env.AGENT_MODEL!;
const live = { mode: 'live', metadata: { requestedModel: model } } as const;
const quiet = 'A quiet room for two';

test('finds a quiet room', { ...live, caseId: 'quiet-room', fixture: quiet }, async ({ run }) => {
  const record = await run(planner(model), { input: quiet });
  expect(record.output).toBe('Ash');
});

test.each(requests, live)('finds a room for $id', async ({ request, room }, { run }) => {
  const record = await run(planner(model), { input: request });
  expect(record.output).toBe(room);
});
```

With a `caseId` you can reword the title later. Each row needs an `id` that is text, and the row is its own fixture. Then run the suite once for each model, and say that the model is what changed:

```sh
AGENT_MODEL=gemma4 npx circuit test evals --output json=reports/gemma.json
AGENT_MODEL=qwen3.5:9b npx circuit test evals --output json=reports/qwen.json
npx circuit report reports/gemma.json reports/qwen.json --experiment requestedModel --out models.html
```

In PowerShell, set `$env:AGENT_MODEL = 'gemma4'` on a line of its own before each run. Keep the file, the suites, the rows and the assertions the same for both. Then look at how many tests the page could compare, and not only at the pass rates:

| The page says | Reason |
| --- | --- |
| Not in the earlier report, or not in the later one | The test ran for one model only, or its file, suite, title or ID differs |
| Not comparable: `fixture` changed | The row, or the `fixture` option, isn't the same |
| Not comparable: `requestedModel` changed | `--experiment requestedModel` is missing |

A scenario that is missing from both reports can't be noticed. For a release, keep a list of the IDs and fixture hashes that have to be there, as the [example for two models](#accepting-two-models) does. They are `id` and `report.fixtureHash` of each case in the JSON report.

The new titles give the tests new IDs, once. Circuit doesn't carry anything over from the old ones:

- **Baselines:** the old tests show as missing and the new ones as added. Save the baseline again with `--save-baseline <name> --update-baseline`. Use one baseline for each model.
- **`--rerun`** with a report from before the change stops with exit code `2`, because its cases no longer exist. Run the suite once for a new report.

### Following a folder of runs

Keep the reports in a folder, and name the folder:

```sh
npx circuit test --output json=reports/2026-12-23.json
npx circuit report reports --out history.html
```

The page lists the runs by their start time, whatever the files are called, and has charts of the pass rate, median time, cost and judge cost of each test. A line joins two runs that follow each other, and only when the test can be compared and both have the number, so a changed prompt or a missing run is a gap. Changed settings or an edited test file leave the line as it is, and are named under "Numbers of every run". `--experiment` works here too.

The folder is the whole history: Circuit doesn't collect, move or delete reports. Reports from before Circuit 0.50.0 have no start time. They come last, and are in the table but not in the charts. For the evidence of a run, write a page of its own report.

### How large it gets

The JSON report has every trial, about 5 kB for an agent with two tool calls and a short answer. A page has the evidence of the trials that didn't pass only, so it stays small until much fails. Measured with 100 tests of an offline agent, Circuit 1.0.0-rc.1, Node 22 and 4 cores, as the median of 5 runs:

| Trials per test | `circuit test` | Memory | JSON report | Page, one failing test |
| --- | --- | --- | --- | --- |
| 1 | 1.1 s | 270 MB | 0.6 MB | 0.04 MB |
| 10 | 2.9 s | 320 MB | 4.8 MB | 0.06 MB |
| 100 | 20 s | 540 MB | 47 MB | 0.24 MB |

When all 10,000 trials failed (measured once), the page had 20 MB and took 2.5 seconds to open. The page of a folder with 100 reports of 4.8 MB took 27 seconds to write and had 4.9 MB.

## Reading a report in a script

`circuit-cli/report` reads a saved JSON report without running a test or loading Vitest. This script prints how each case's trials ended:

```js [trial-counts.mjs]
import { loadReport } from 'circuit-cli/report';

const report = await loadReport('reports/circuit.json');
for (const { name, verdict, counts } of report.cases) {
  console.log(`${name}: ${verdict}, ${counts.passed} of ${counts.planned} passed, ${counts.errors} errors`);
}
```

```sh
npx circuit test --output json=reports/circuit.json
node trial-counts.mjs
```

It reads the two versions of the report that exist, and returns the same shape for both. Version 2 came with Circuit 0.37.0. Any other version is an error that names the version found and the versions supported, before anything is counted. A damaged record is an error too, and so is a report that can't be right: a trial number that repeats or is above the planned number, a case whose report names another test, or a record that belongs to another attempt.

Each case has `trials`, and each trial has one final `verdict` and its `attempts` in order. Records and findings are only on attempts:

```js
for (const trial of report.cases[0].trials) {
  console.log(trial.verdict); // counts once, however often it was retried
  for (const attempt of trial.attempts) console.log(attempt.verdict, attempt.records.length);
}
```

To judge the result, look at the trial or at `counts`. For the time, calls, tokens and cost of a case, use its `metrics`:

```js
const { metrics } = report.cases[0];
console.log(metrics?.cost, metrics?.evaluator?.calls, metrics?.evaluator?.cost);
```

They cover every attempt of every trial, retries included. The agent's numbers don't include its judges, which are in `metrics.evaluator`. Three values look alike but aren't: `0` was measured, `null` couldn't be measured, such as the cost when a provider doesn't report it, and a missing field isn't in the report. A total is also `null` when there was nothing to add up: with `evaluator.calls: 0`, a `null` cost means that no judge gave a verdict, not that the cost is unknown. The same goes for the agent's numbers with `executions: 0`. Don't work out judge calls from the number of trials, because a trial that fails before its judge makes none.

`evaluator.calls` counts verdicts. An appealed verdict is one call there, although two models were asked, and so is a verdict that the [run budget](/guide/budgets#run-budgets) stopped before the call. `evaluator.appeals` has the appeals: `upheld` and `overturned` made a second call, and `skipped` didn't. `evaluator.tokens` and `evaluator.cost` include those second calls. A check that ended in an error, such as a judge's outage, isn't in any of these totals, whatever it cost. If the appeals judge failed, that includes the first verdict. The time of one judged check is `durationMs` on its finding. For [judge tests](/guide/judge-tests), which don't measure it, that is `0`.

An attempt that failed because a value couldn't be recorded has `evidenceError`, with the `path`, `reason` and `hint` from the [error](/reference/errors#executionerror). It never has the value.

An attempt that ended with a failed Vitest matcher or `toHaveState` can have `mismatch`, the [first difference](/guide/assertions#what-a-failed-check-shows) that the matcher saw:

```json
{
  "matcher": "toMatchObject",
  "path": ["room", "name"],
  "expected": { "value": "Ash" },
  "actual": { "value": "Suite 4" }
}
```

`path` has names as text and positions as numbers. A side has one of three fields: `value` is JSON, `missing: true` is a property or an entry that isn't there, and `text` stands for what JSON doesn't have, such as `undefined`, or for a long value, with `cut: true`. Every trial has its own, also when the terminal shows several as one.

An attempt can also say which [live model calls got no reply](/guide/live-mode#when-the-model-doesn-t-reply), from version 1.0.1 on. `failure` is the call that ended the attempt, and `unansweredCalls` has an entry for each execution with a call that got none:

```json
{
  "failure": { "stage": "model-call", "kind": "rejected", "status": 404, "replies": 0 },
  "unansweredCalls": [{ "executionId": "0f9c…", "calls": 1, "replies": 0 }]
}
```

`kind` is `rejected`, `connection`, `timeout` or `unknown`. `status` is there for a rejected call, and `code` has a network code such as `ECONNREFUSED`. `replies` counts the other live calls of that execution that got one. In `unansweredCalls`, `calls` counts the live calls that were sent, without the ones that a budget refused, and `executionId` is the `id` of the record. An attempt whose agent handled the error has `unansweredCalls` and no `failure`. Neither has any text from the provider.

`evidence`, on trials and attempts, says whether the agent ran, and if not, why:

| `evidence` | Meaning |
| --- | --- |
| `recorded` | The agent ran. A completed run has `outputAvailable: true` even when the output is empty. A failed run has `false`. |
| `blocked` | The setup was refused, such as live mode without a live adapter. The reasons are in the case's `configurationErrors`. Runs from before the refusal are still in `records`. |
| `missing` | No agent run was recorded, such as when the test failed before its first `run`. |

A case has `disagreements` when one of its verdicts contradicts the rest of it, such as a failed case whose trials all passed. Each has a `path` in the report and a `message`. It isn't listed when the report explains the verdict, such as with a critical criterion or the message of a failed hook. Circuit itself writes one in two cases: a hook that throws an error without a message, and a test that Vitest's `fails` option turns around. Otherwise, look at how the file was changed.

`counts.missing` is something else: planned trials that never got an outcome. A skipped test, a plain Vitest test and a test that failed before its first trial, such as in a `beforeEach` hook, have no trials at all, so check the case's `verdict` too. Faults outside any test, such as a file that failed to load, are in `report.errors`. See the [API](/reference/api#circuit-cli-report) for every field.

### Requiring a reply in every trial

A trial in which the model never answered counts as failed, and `minPassRate` can [absorb it](/guide/live-mode#when-the-model-doesn-t-reply). A trial can also pass without the model, with a fallback of your agent. If your evaluation is only complete with an answer in every trial, check that after the run:

```js [every-trial-answered.mjs]
import { loadReport } from 'circuit-cli/report';

// A live run has this event only after a model call that returned a reply.
const isAnswered = ({ mode, events }) => mode === 'live' && events.some(({ type }) => type === 'model.responded');

const report = await loadReport('reports/circuit.json');
const cases = report.cases.filter(({ verdict }) => verdict !== 'skip');
const unproven = cases.flatMap(({ id, name, trials, counts }) => [
  ...trials
    .filter(({ attempts }) => {
      // The last attempt decides. Earlier ones were outages that Circuit retried.
      const { trialId, records, failure, unansweredCalls = [] } = attempts.at(-1);
      // A test can add the record of another test, for reference. That one has other IDs.
      const isOwn = (record) => record.testId === id && record.trialId === trialId;
      // A run that isn't in the records can still have left a call without any reply.
      const isSilent = [failure, ...unansweredCalls].some((call) => call?.replies === 0);
      return isSilent || !records.some(isOwn) || !records.every(isAnswered);
    })
    .map(({ trial }) => `${name}, trial ${trial}`),
  ...(trials.length && !counts.missing ? [] : [`${name}, not every trial ran`]),
]);
if (!cases.length) unproven.push('no test ran');
if (unproven.length) {
  console.error('No proof of a model reply:\n' + unproven.join('\n'));
  process.exitCode = 1;
}
```

It looks for a reply in the [records](/guide/execution-records), and doesn't take a missing `unansweredCalls` for one. That field is also missing when the agent sent no call, when a budget refused it, when your redaction masks the name and in reports from before 1.0.1. What it accepts:

- The last attempt has a run of its own with a reply. A record that the test added, from another test or from `runAgent`, doesn't count as one.
- Each run in the attempt has at least one reply, also the added ones. A run that got an error first and then an answer has it. One answered run doesn't make up for a silent one.

It can't see a run that left nothing in the report. What you start with `runAgent` in place of `run` isn't in the records, and only `unansweredCalls` and `failure` show that its call got no reply. Without them, such as in a report from before 1.0.1 or when your redaction masks them, or when that run sent no call at all, the check doesn't notice it. Use `run`, or add the record to `records`.

The check is stricter than Circuit's verdict and doesn't change it, so keep the exit code of `circuit test` too. Give it a report of live evaluations only. It also names a test that runs no agent, or runs one in mock mode, and an agent whose calls [don't go through Circuit](/guide/live-mode#when-the-model-doesn-t-reply). It can't tell where the provider function got its text. If yours returns a fallback itself, that counts as a reply.

## Comparing two reports

::: warning Experimental
`pairReports` can change in a minor release. See [Compatibility and upgrades](/guide/compatibility#experimental).
:::

A baseline has to be saved before the run that you compare. For two reports that you already have, `circuit report` [makes a page](#comparing-two-runs). For your own checks, such as a release gate, `pairReports` finds the cases that can be compared. The page uses it too, with its defaults. It reads only the reports, so it needs no credentials and runs no tests:

```js [compare-models.mjs]
import { loadReport, pairReports } from 'circuit-cli/report';

const before = await loadReport('reports/model-a.json');
const after = await loadReport('reports/model-b.json');
const { pairs, summary } = pairReports(before, after, { experiment: ['requestedModel'] });

for (const { name, status, reasons } of pairs) {
  console.log(`${status}: ${name}`, reasons.map(({ field, problem }) => `${field} ${problem}`).join(', '));
}
console.log(`${summary.cases.matched} comparable cases, change in pass rate: ${summary.passRateChange}`);
```

| `status` | Meaning |
| --- | --- |
| `matched` | Same stable ID, and nothing known to differ except what you declared |
| `changed` | A condition differs |
| `uncertain` | The reports can't show that the conditions are equal |
| `added`, `removed` | Only the later or only the earlier report has the case |

`reasons` has a `field` and a `problem`: `changed`, `unknown` when a report doesn't say, or `redacted` when two values are equal only because both were [redacted](/guide/redaction). A problem of `reassigned` means that both reports have the same values, but used them with other inputs. For the `id` field the problem is `duplicate`, or `unstable` for an ID that can change between runs. For the `counts` field the problem is `invalid`: the counts give no pass rate from 0 to 1, which only happens in a report that your script built or changed. Cases with an `id` problem are never paired, and neither are cases that only share a name. A test that was skipped has an unstable ID, so it's uncertain in one report and added or removed in the other.

### Declaring the experiment

List what you changed on purpose in `experiment`. Any other difference excludes the pair. You can declare `fixture`, `mode`, `adapter`, `agentHash`, `promptHash`, `requestedModel`, `modelVersion`, `sampling`, `tools`, `toolDefinitions` and `seed`. `requestedModel` covers `modelVersion` too.

The agent's input, how it was run, the rubric, the judge and the [task](/guide/judges#the-task-under-test) that the judge got have to be the same, and can't be declared. The report has only a hash of the task. To compare judges, [run both over one case file](/guide/judge-tests#comparing-judge-versions).

The `workload` field is how the inputs were run: in which share of the trials, and in which order inside a trial. Three trials with one easy and two hard inputs can't be compared with two easy ones and one hard one, although both have the same inputs. The number of trials and their order don't matter, so repeating every input ten times is fine. The order of runs that overlapped doesn't matter either, but the runs before and after them still have to come in the same order. What your agent does inside a run, such as its choice of tools, isn't compared.

If the model is part of your `fixture`, its hash differs as well, and a hash can't show which part changed. Declare both: `experiment: ['requestedModel', 'fixture']`. The recorded input is still compared.

Each pair keeps the evidence behind its status:

- `fingerprints` has the original values from both reports, and `allowed` lists the declared fields that differ.
- `unverified` lists fields that can't be confirmed but don't exclude the pair, such as an `agentHash` that neither report has. Set it in your adapter's [metadata](/guide/running-agents#run-options) to have it checked. `rubric` and `judge` are listed when neither report has a verdict and one of them has no passing trial, because a trial that stops early may not reach its judge. `task` is listed for the same reason, and when neither report has its hash. That is so for reports from before Circuit 0.44.0, and for a [custom matcher](/guide/custom-matchers) that calls `evaluate` itself. If only one report has the hash, a judged case is `uncertain`. `judge` is also listed for an evaluator without [`defineJudge`](/guide/judges), because the report has only its provider and model.
- `noted` lists what differs around the run: `config` for the settings, `test` for the test file, `framework` for Circuit's version, `lockfile` and `commit`. An edited assertion shows only here, so look at it before you trust a change. If a report doesn't have one of these, it's in `unverified`.

### Stricter comparisons

By default, other settings or an edited test file don't exclude a pair, because they often change for a good reason. For a release gate, name what has to be equal in `require`:

```js
const { summary, conditions } = pairReports(before, after, {
  experiment: ['requestedModel'],
  require: { config: 'unchanged', test: 'verified' },
});
```

| Level | A pair is excluded when |
| --- | --- |
| `unchanged` | the field is known to differ |
| `verified` | the field is known to differ, or a report can't show that it's the same |

You can require `config`, `test`, `framework`, `lockfile` and `commit`, and also `rubric`, `judge`, `task` and any variable that you didn't declare in `experiment`. A difference in those already excludes a pair, so only `verified` makes them stricter: it also excludes what would be in `unverified`. An excluded pair has the field in its `reasons` and counts in `summary.cases`, but not in the pass rates. If no pair is left, `passRateChange` is `null`.

`config` covers all the [settings that a comparison watches](/reference/config#settings-that-a-comparison-watches), such as `trials`, `minPassRate`, `timeout` and `mode`. The report has only their hash, which can't show which one changed. So don't require `config` when one of them is what you compare, such as mock against live mode. A lower `minPassRate` can turn a failed case into a passed one, while its pass rate stays the same.

`conditions` sums up what changed around the run, whatever you require. It covers the cases that both reports have:

```js
for (const [name, { before, after, changed, unknown }] of Object.entries(conditions)) {
  if (changed.length) console.log(`${name} changed from ${before} to ${after} in ${changed.length} cases`);
  if (unknown.length) console.log(`${name} can't be confirmed in ${unknown.length} cases`);
}
```

`changed` and `unknown` have case IDs. A project without Git or a lockfile has those as `unknown`. A commit is `unknown` too when files differed from it in both runs, because the changes may not be the same. Such a commit ends with `+changes`. So is a value that only one report has, when no trial of the other ran to the end, because it may have stopped before it got there. A [judge test](/guide/judge-tests) runs no agent, so only its `config` is known.

### What the summary counts

`summary` covers matched pairs only, so a case that one report doesn't have can't move it. `summary.cases` has the number of cases with each status. Look at it too, because a small share of matched cases says little about the whole suite.

A case can also leave the summary because it got worse. If every later trial fails at its first check, the inputs and judges after it are never reached. The same goes for a test that runs one input several times. The pair is then `uncertain`, and `passRateChange` doesn't include the drop. Compare `before.counts` and `after.counts` of the uncertain pairs before you call a change safe.

`passRate` is the mean of the cases' pass rates. Each case has the same weight, however many trials it had, and errors and missing trials count as not passed, as in the report. `passRateChange` is a fraction: `-0.05` is five percentage points down.

Cases with different numbers of trials are still compared. `equalTrials` marks them, `summary.unequalTrials` counts them, and `counts.planned` on `before` and `after` has the numbers. The rate of a case with few trials is less certain. `trials` on each side of the summary has the sums, for reference.

## Where to keep baselines

The baseline directory must exist in CI. Either commit `.circuit/baselines/` to the repository, or restore it from a cache or artifact produced on your main branch.

## Capping spend across a run

`budget` and `testBudget` cap one execution or one test. To cap a whole CI run across every worker, for example when the suite calls a live model or an LLM judge, configure [`runBudget`](/guide/budgets#run-budgets).

## Accepting two models

A green run doesn't say that every test you count on was there. Without the variable that turns live mode on, a suite can pass with its offline tests alone. And `pairReports` can't miss a test that neither report has.

The [`examples/model-acceptance`](https://github.com/BrianRHenderson/circuit-cli/tree/main/examples/model-acceptance) folder is a script for a release that needs both of two models. It isn't a Circuit command: copy the folder and change it to your own rules. It uses `pairReports`, which is [experimental](/guide/compatibility#experimental).

| File | Content |
| --- | --- |
| `workload.ts` | What has to be there: two models and ten scenarios, each with its case ID, title, fixture hash, three trials and at most one retry for each |
| `rooms.circuit.test.ts`, `scenarios.ts` | The suite: the ten live tests, and offline tests that need no model |
| `accept.ts` | Runs the suite once for each model, one after the other, then checks |
| `check.ts` | The rules |

Commit everything first, because a run with changed files isn't accepted. Then name the commit:

```sh
node examples/model-acceptance/accept.ts --live --revision <full commit>
```

Node before 22.18 needs `--experimental-strip-types` after `node`. The models come from Ollama at `http://127.0.0.1:11434`, or from the server in `OLLAMA_URL`. Without `--live` no model is called.

Each run gets a new folder, in `.circuit/acceptance` or where `--out` says. It has the two JSON reports, `runs.json` with how each process ended, and `acceptance.json` with the result. If you choose the folder yourself, keep it out of Git's sight. Otherwise the first report counts as a changed file in the second run. To check a folder again without running anything:

```sh
node examples/model-acceptance/accept.ts --check <folder> --revision <full commit> --json
```

| Exit code | Meaning |
| --- | --- |
| `0` | Accepted: 10 comparable scenarios, 20 combinations of model and scenario, 60 passing live trials |
| `1` | A model was tested and failed: at least one trial shows its complete answer, and the test refused it |
| `3` | No failure is proven, but evidence is missing or doesn't fit, such as another commit, a mocked trial or an old report |
| `2` | The script couldn't start |

It is stricter than the suite on purpose. One failed trial is enough, whatever `minPassRate` allows. The first process of a model counts, even when a later one passes. A retry stays part of its trial, and is only possible after an outage. Offline tests are never counted as trials, but one that didn't pass gives `3`.

`reasons` in `acceptance.json` names each problem with its model, case and trial, and what was expected and found. `field` names the value in the report's summary or in `runs.json`. It has no inputs, outputs or error messages of the agent. The reports next to it do.

#### Failed or incomplete

Each reason has a `kind`. A trial is `failed` only with the evidence that a passing one needs: live, on the declared commit, with the declared model and fixture, and with a complete reply behind the agent's last step. The exit code of a process or a report proves nothing by itself. `circuit test` also exits with `1` when the server refuses a request, or when an offline test fails.

| What happened | `kind` | Exit code |
| --- | --- | --- |
| The model chose a wrong room, or one that it wasn't offered | `failed` | `1` |
| The reply was cut off, or the server refused to answer | `incomplete` | `3` |
| An offline test failed, and all 60 live trials passed | `incomplete` | `3` |
| A failed trial that was mocked, or ran on another commit or with another model | `incomplete` | `3` |
| A failed trial in the report of a process that never started, or in the evidence of another trial | `incomplete` | `3` |
| One model failed, and evidence for something else is missing | both | `1` |

In the last row the failure decides, because more evidence can't undo it. The other reasons are still listed.

#### What is checked

- **The answer is complete.** A reply that was cut off can still be valid JSON with the right room. The example's agent uses [`wrapOpenAI`](/guide/wrapping-agents#openai-and-anthropic-sdk-agents), which reads `finish_reason`. Only `stop` counts here, because the agent offers no tools. With `length`, `content_filter`, an unknown reason or none, the trial is an error and the reason is `interrupted`. OpenAI's API requires the field, and Ollama sends it with each finished reply. For a server that leaves it out, change the client in `ollama.ts`, and only if you know how that server reports a reply that was cut off.
- **The report's summary fits its trials.** `loadReport` counts the trials itself and leaves out the numbers that the file has for them. The example compares both, for each case, and refuses a difference as `inconsistent-counts`.
- **`runs.json` has one process for each declared model, and no other.** Each has an exit code or a signal, not both, and ended after it was launched. The second one started after the first had ended.
- **Each process started.** One with neither an exit code nor a signal didn't, so a report under its name is from something else: `report-unlaunched`. It counts for nothing, neither as a pass nor as a failure. A process that a signal ended did start. The report is written after the last trial, so a failed trial in it still counts as one.
- **Each trial has evidence of its own.** Circuit gives every attempt and every agent run a new ID. When one stands in two places, of one model or of both, the reasons are `reused-attempt` and `reused-execution`. None of these trials counts, because nothing says where the evidence belongs. The same answer in every trial is fine, and so are several agent runs in one trial.
- **The attempts before a retry are possible.** There can't be more than `retries` allows (`too-many-attempts`), and Circuit only repeats a trial after an outage. An attempt that ended in another way is an `earlier-attempt`: a pass, a failure, an interrupted reply, a complete answer that the agent couldn't use, a critical violation, a refused setup, a failed cleanup, or a completed run. If its record names a model, that has to be the declared one (`requested-model`). `attempt` in a reason says which one it was. The report doesn't say what caused an error, so one that shows none of these is accepted as an outage. For a suite that runs the agent twice in one test or catches its errors, or an agent that can lose a connection right after a reply, look at `noOutage` in `check.ts` first.

A provider that names its model in the reply has to name the one that was asked for. One that says nothing is still accepted, and `reportedAs` is then empty: the report shows which model was requested, not which one answered.

### Your own workload

Keep `workload.ts` apart from the suite, and don't generate one from the other. A scenario that is deleted would then vanish from both.

The case IDs and fixture hashes are `id` and `report.fixtureHash` of each case in a JSON report. An ID depends on the test file's place next to `circuit.config.ts` and on `caseId`, and a hash on the whole fixture. When either changes, the check stops and shows the new hash. Look at what changed before you copy it. Write down `trials` and `retries` as the suite has them.

### Checking a version before its release

To test a packed version of Circuit, install the archive in the project that has the folder, and commit the new lockfile:

```sh
npm install --save-dev ./circuit-cli-<version>.tgz
```

Keep with the result: the commit and checksum of the package, the application's commit, both models as requested and as reported, both exit codes, the counts and the reasons. Say whether a real model or a stand-in answered, because the result can't tell. A failed live run stays a failed run, also when the script itself did everything right. Keep its folder, and use a new one for the next try.
