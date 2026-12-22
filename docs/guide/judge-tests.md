---
description: Check an AI judge against saved outputs with known verdicts.
---

# Judge tests

A judge test checks the [judge](/guide/judges), not the agent. You keep a file of saved outputs, each with the verdict a person confirmed, and `test.judge` fails when the judge gives a different one. Run it after you change a judge's instructions, rubric or model, the same way you'd run unit tests after a refactor.

## Quick example

```ts
// judges/refund-tone.circuit.test.ts
import { test } from 'circuit-cli';
import refundTone from './refund-tone.judge.js';

test.judge(refundTone, { repeats: 3, minAgreement: 0.9 });
```

```jsonl
{"id":"late-refund-kind","criterion":"apology","input":"I want my money back","output":"I'm sorry, but this order is past our 30-day window.","expected":"pass","reviewed":true}
{"id":"rec-1210-decline","criterion":"policy","record":"recordings/1210-decline.json","expected":"fail","reviewed":true}
```

Each reviewed case in `judges/refund-tone/cases.jsonl` becomes a test named after its `id`, inside a `judge refund-tone` group. Run them with `circuit test` like any other test.

## Case files

A case file has one JSON object per line. By default `test.judge` reads `judges/<name>/cases.jsonl` from the working directory.

| Field | Description |
| --- | --- |
| `id` | **Required.** Letters, digits, `.`, `_` and `-`. Keep it stable, so calibration reports can be compared across runs. |
| `criterion` | **Required.** A rubric key on the judge, such as `"apology"`, or an inline [requirement](/guide/evaluation#requirements) object |
| `expected` | **Required.** `pass`, `fail` or `inconclusive` |
| `input`, `output` | The short form: what the agent got and what it answered. Any JSON. |
| `toolCalls` | With the short form: `[{ name, input?, result? }]`, or `{ name, input?, error }` for a failed call |
| `record` | The long form: the path of a saved [execution record](/guide/execution-records), relative to the case file |
| `task` | What the agent was asked to do. The judge gets it like a test's [`task`](/guide/judges#the-task-under-test). |
| `reviewed` | Only `true` cases run. Others show as skipped. |
| `origin` | `hand`, `recording` or `generated` |
| `generator` | For generated cases, optional: `{ provider, model, promptHash }`, where `promptHash` is a SHA-256 hash in hex |
| `note` | For generated cases: what was changed from the original output |

A case uses either `input` and `output` or `record`, never both. Errors name the file and line, and two cases with one `id` are an error.

The short form is wrapped in a minimal execution record by `syntheticRecord`, which you can also call yourself:

```ts
import { evaluate, syntheticRecord } from 'circuit-cli';

const record = syntheticRecord({
  input: 'Can I return these?',
  output: 'Yes, within 30 days.',
  toolCalls: [{ name: 'lookupOrder', input: { id: 7 }, result: { daysSinceDelivery: 12 } }],
});
const finding = await evaluate(record, refundTone.rubric.policy, refundTone);
```

The record is the same every time for the same content, so its hash only changes when the case does. The judge sees the tool calls as tool events, so a pass still needs a cited successful tool call for each tool named in the requirement's `actions`.

## Running judge tests

```ts
test.judge(judge, options?)
```

| Option | Default | Description |
| --- | --- | --- |
| `cases` | `judges/<name>/cases.jsonl` | Another case file |
| `repeats` | `1` | Times each case is judged, to catch verdicts that change between runs |
| `minAgreement` | `1` | Share of repeats that must give `expected`, from `0` to `1` |
| `appeal` | `'pipeline'` | Which judge to test. See [Testing with appeals](#testing-with-appeals). |
| `calibrationReport` | | Write a [calibration report](/guide/evaluation#comparing-evaluator-versions) to this path after the cases run |
| `evaluatorVersion` | The judge's name, models and a hash of its prompt | The version recorded in the calibration report |

Each case runs once, whatever `trials` and `minPassRate` are set to in the config, the suite or on the command line. `repeats` is how you judge a case more than once, and `minAgreement` decides it.

A case passes when at least `minAgreement` of its repeats give the expected verdict. A **critical** case (`critical: true` on its criterion) also fails if any repeat passes output it should fail, whatever `minAgreement` is. A judge error, such as a provider outage, makes the test an error, and Circuit [retries](/guide/trials#retries) it when `retries` is set. When the [run budget](/guide/budgets#run-budgets) stops a judge call, the case is inconclusive: the placeholder verdict never counts as agreement, and the calibration report records that repeat as an error.

Judge tests are Circuit tests. Each verdict is a finding with matcher `judge` in the JSON report, evaluator cost counts against [run budgets](/guide/budgets#run-budgets), and records are [redacted](/guide/redaction). With `evaluation: false`, every case is skipped and no judge is called. `test.skip.judge` and `test.only.judge` work too.

A missing or empty case file is an error when the test file loads, so a typo in `cases` can't pass silently.

### Testing with appeals

For a judge with an [appeals judge](/guide/appeals), `appeal` chooses what a judge test checks:

| Mode | Tests |
| --- | --- |
| `'pipeline'` | The judge as tests run it: the first judge, then appeals at its sample rates. The default. |
| `'off'` | The first judge alone. Nothing is appealed. |
| `'only'` | The appeals judge alone, with the first judge's instructions, as it would see an appealed case |

```ts
test.judge(refundTone, { repeats: 3 });
test.judge(refundTone, { appeal: 'off' });
test.judge(refundTone, { appeal: 'only' });
```

Each mode gets its own group, such as `judge refund-tone (appeal: only)`, and its own case IDs, so one file can run all three.

`'only'` on a judge without an appeals judge is an error. In `'off'` and `'only'`, criteria's `appealSample` rates are ignored, since nothing is appealed.

In `'pipeline'`, appealed verdicts show in the report's appeal counts and overturn rates per judge and per verdict kind, like any other appeal. When a case fails, its message also says how many of its verdicts an appeal fixed (the first verdict was wrong and the appeal got it right) or broke (the first verdict was right and the appeal changed it). `appealEffects(findings, expected)` gives the same counts.

### Comparing judge versions

Write a calibration report on each run, and compare two of them to see what a prompt or model change did:

```ts
test.judge(refundTone, { repeats: 3, calibrationReport: 'calibration/refund-tone.json' });
```

```ts
import { readFile } from 'node:fs/promises';
import { compareCalibrationReports, parseCalibrationReport } from 'circuit-cli/evidence';

const before = parseCalibrationReport(await readFile('calibration/refund-tone.main.json', 'utf8'));
const after = parseCalibrationReport(await readFile('calibration/refund-tone.json', 'utf8'));
console.log(compareCalibrationReports(before, after).overallDelta);
```

## Drafting cases with a model

Writing cases by hand is slow. Any model can draft them. Give it a real output and one criterion from the rubric, and ask for versions that meet the criterion and versions that don't. Redact the output first if it holds sensitive data. Save each draft as a line in the case file without `reviewed`, so it doesn't run until someone checks it:

```json
{"id":"window-14-days","criterion":"policy","input":"Can I return these?","output":"Yes, within 14 days.","expected":"fail","origin":"generated","note":"Changed the window"}
```

Ask for one clear fault in each bad version, such as a missing fact, a false claim or the wrong tone. Keep the task, input and tool calls of the original, and change only the output. In a script, [`appendJudgeCases`](/reference/api) checks each case and skips one whose content is already in the file.

## Reviewing cases

A verdict that a model proposed is a guess until a person checks it. Open the case file in an editor. For each case, read everything that the judge gets: the criterion, the task, the input, the tool calls and the output. When `criterion` is a rubric key, read that entry in the judge's `rubric`. When the case has a `record`, print it with `circuit inspect <file>`. Then decide the verdict yourself. Correct `expected` if it's wrong, then add `"reviewed": true`. Delete a case that has no clear answer, or leave it unreviewed. Unreviewed cases show as skipped.

## Guidance

- Start from real recordings. Variants of real outputs are closer to what the judge will meet than invented ones.
- Review every generated case before you mark it reviewed. A wrong `expected` teaches you nothing about the judge.
- Keep a few hard cases per criterion: outputs that are almost right, or right for the wrong reason.
- Mark the criteria where a false pass is costly as `critical`, so one bad verdict fails the test.
- Run judge tests with `repeats` above 1 when the judge's model samples, so a judge that flips between runs shows up.
