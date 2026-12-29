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
| `id` | **Required.** Letters, digits, `.`, `_` and `-`. Keep it stable, so you can find the same case in two reports. |
| `criterion` | **Required.** A rubric key on the judge, such as `"apology"`, or an inline [requirement](/guide/evaluation#requirements) object |
| `expected` | **Required.** `pass`, `fail` or `inconclusive` |
| `input`, `output` | The short form: what the agent got and what it answered. Any JSON. |
| `toolCalls` | With the short form: `[{ name, input?, result? }]`, or `{ name, input?, error }` for a failed call |
| `record` | The long form: the path of a saved [execution record](/guide/execution-records), relative to the case file |
| `task` | What the agent was asked to do. The judge gets it like a test's [`task`](/guide/judges#the-task-under-test). |
| `reviewed` | Only `true` cases run. Others show as skipped. |
| `reviewDecision` | Optional: the reviewer's current decision, `pass`, `fail` or `ambiguous`. On a reviewed case it must match `expected`, so leave it out when `expected` is `inconclusive`. |
| `firstReviewDecision` | Optional: the reviewer's first decision, kept as history. Never checked against the other fields. |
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
| `concurrency` | `4` | How many repeats of a case are judged at once. After an error, no other repeat starts |
| `allowUnreviewed` | `false` | Omit the reviewed-case check. An entirely skipped run still exits with code 2. |

Each case runs once, whatever `trials` and `minPassRate` are set to in the config, the suite or on the command line. `repeats` is how you judge a case more than once, and `minAgreement` decides it.

All repeats of a case share one [trial limit](/guide/budgets#trial-limit), and only `concurrency` of them run at once. With many repeats or a slow judge, raise `trialTimeout` for the suite: `suiteTest({ trialTimeout: 900_000 }).judge(judge, { repeats: 50 })`.

A case passes when at least `minAgreement` of its repeats give the expected verdict. A **critical** case (`critical: true` on its criterion) also fails if any repeat passes output it should fail, whatever `minAgreement` is. A judge error, such as a provider outage, makes the test an error, and Circuit [retries](/guide/trials#retries) it when `retries` is set. When the [run budget](/guide/budgets#run-budgets) stops a judge call, the case is inconclusive: the placeholder verdict never counts as agreement. When the judge gives [no usable reply](/guide/judges#what-the-model-sees), the test is an error, even for a case that expects `inconclusive`.

Judge tests are Circuit tests. Each verdict is a finding with matcher `judge` in the JSON report, evaluator cost counts against [run budgets](/guide/budgets#run-budgets), and records are [redacted](/guide/redaction). With `evaluation: false`, every case is skipped and no judge is called. `test.skip.judge` and `test.only.judge` work too.

A missing or empty case file is an error when the test file loads, so a typo in `cases` can't pass silently.

Cases that nobody has [reviewed](#reviewing-cases) are skipped. Each judge also gets a test named `has a reviewed case`. It fails while none is reviewed, so an unchecked judge can't look healthy in CI. Pass `allowUnreviewed: true` to omit this check while you're still collecting cases. A run in which every test is skipped exits with code 2.

For a reviewed case with a `record`, the fixture fingerprint includes the contents of the saved execution. A change between registration and evaluation stops that case before judging. A missing or unreadable record affects only its case, so you can still run other tests in the file. If `--rerun` selects that case, Circuit stops before running any tests because it cannot verify the saved evidence.

### Testing with appeals

`test.judge` runs a judge as your tests do, so an inconclusive verdict goes to its [appeals judge](/guide/appeals). To check each model alone, define a judge without `appeal` for each one and run both over the same cases:

```ts
const cases = 'judges/refund-tone/cases.jsonl';
const shared = { instructions, rubric };
const first = defineJudge({ ...shared, name: 'refund-tone-first', evaluator: smallModel });
const appeals = defineJudge({ ...shared, name: 'refund-tone-appeals', evaluator: strongModel });

test.judge(refundTone, { cases }); // smallModel, with strongModel as its appeals judge
test.judge(first, { cases });
test.judge(appeals, { cases });
```

### Comparing judge versions

To see what a new prompt or model changes, run both judges over the same case file. Give them different names, so each gets its own group in the report:

```ts
const cases = 'judges/refund-tone/cases.jsonl';
test.judge(refundTone, { cases, repeats: 3 });
test.judge(refundToneNext, { cases, repeats: 3 });
```

A case that fails in only one group is one where the judges differ. The [JSON report](/guide/ci) has every verdict and explanation.

## Drafting cases with a model

Writing cases by hand is slow. Any model can draft them. Give it a real output and one criterion from the rubric, and ask for versions that meet the criterion and versions that don't. Redact the output first if it holds sensitive data. Save each draft as a line in the case file without `reviewed`, so it doesn't run until someone checks it:

```json
{"id":"window-14-days","criterion":"policy","input":"Can I return these?","output":"Yes, within 14 days.","expected":"fail","origin":"generated","note":"Changed the window"}
```

Ask for one clear fault in each bad version, such as a missing fact, a false claim or the wrong tone. Keep the task, input and tool calls of the original, and change only the output. In a script, [`appendJudgeCases`](/reference/api) checks each case and skips one whose content is already in the file. If the file has that content only with another verdict, it's skipped too, and a warning names the file and both cases. Pass `{ onConflict }` as the third argument to handle that yourself.

## Reviewing cases

A verdict that a model proposed is a guess until a person checks it. Open the case file in an editor. For each case, read everything that the judge gets: the criterion, the task, the input, the tool calls and the output. When `criterion` is a rubric key, read that entry in the judge's `rubric`. When the case has a `record`, print it with `circuit inspect <file>`. Then decide the verdict yourself. Correct `expected` if it's wrong, then add `"reviewed": true`. Delete a case that has no clear answer, or leave it unreviewed. Unreviewed cases show as skipped.

To keep a record of a disagreement, set `"reviewDecision": "ambiguous"` and leave the case unreviewed. Once it's resolved, move the old decision to `firstReviewDecision`:

```json
{"id":"window-14-days","criterion":"policy","input":"Can I return these?","output":"Yes, within 14 days.","expected":"fail","reviewed":true,"firstReviewDecision":"ambiguous","reviewDecision":"fail"}
```

A reviewed case whose `reviewDecision` is `ambiguous`, or differs from `expected`, is an error when the file loads, so an unresolved case can't be scored.

## Finding labels that disagree

::: warning Experimental
`lintJudgeCases` can change in a minor release. See [Compatibility and upgrades](/guide/compatibility#experimental).
:::

Two cases with the same content and different `expected` verdicts can't both pass. `lintJudgeCases` finds them:

```js [lint-cases.mjs]
import { lintJudgeCases, readJudgeCases } from 'circuit-cli';

const { conflicts, comparedByPath } = lintJudgeCases(readJudgeCases('judges/refund-tone/cases.jsonl'));
for (const { kind, cases } of conflicts)
  console.log(kind, cases.map(({ id, expected, line }) => `${id} expects ${expected} (line ${line})`).join(', '));
if (conflicts.some(({ kind }) => kind === 'reviewed')) process.exitCode = 1;
```

Cases have the same content when the judge would get the same criterion, task, input, output and tool calls. Pass `{ judge }` to also match a rubric key with an inline criterion that says the same. The `kind` is `reviewed` when reviewed labels contradict each other, and `draft` when only an unreviewed case differs. The result has IDs, verdicts and lines, and never the content.

**Independent annotators.** A conflict isn't an error, so two people can label the same content. Keep each person's labels in a file of their own, and lint both together: `lintJudgeCases([...readJudgeCases('ann.jsonl'), ...readJudgeCases('bo.jsonl')])`. Settle each conflict before you copy the case to the file that `test.judge` runs. In one file, both labels would be scored.

**Saved records.** Cases with a `record` are the same only when they name the same file. Copies of a record, and a record next to a case with `input` and `output`, aren't compared, because the files aren't read. `comparedByPath` lists these cases, so check them yourself.

## Guidance

- Start from real recordings. Variants of real outputs are closer to what the judge will meet than invented ones.
- Review every generated case before you mark it reviewed. A wrong `expected` teaches you nothing about the judge.
- Keep a few hard cases per criterion: outputs that are almost right, or right for the wrong reason.
- Mark the criteria where a false pass is costly as `critical`, so one bad verdict fails the test.
- Run judge tests with `repeats` above 1 when the judge's model samples, so a judge that flips between runs shows up.
