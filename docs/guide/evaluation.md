---
description: Grade qualities code can't check with an explicit, citation-backed evaluator.
---

# Model-graded evaluation

Some things are hard to check with code: "explains the return window", "apologizes before declining", "doesn't promise a delivery date". For these, Circuit can ask an **evaluator**, usually an LLM judge, for a verdict backed by citations into the trace.

::: info Nothing is sent by default
Evaluation only happens when you supply an evaluator. The default test suite makes no provider calls.
:::

## Quick example

```ts
import { test, expect } from 'circuit-cli';
import { openAIEvaluator } from 'circuit-cli/evidence';

const judge = openAIEvaluator({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.JUDGE_MODEL!,
});

test('explains the return window', { evaluator: judge }, async ({ run }) => {
  const record = await run(agent, { input: 'Can I return these shoes?' });
  await expect(record).toMeetCriterion('Explains that returns are accepted within 30 days');
});
```

`toMeetCriterion(criterion, evaluator?)` uses the evaluator you pass, or the test's `evaluator` option.

::: tip Fit the judge to your agent
[AI judges](/guide/judges) add instructions about your agent, a rubric of named criteria and the test's task, and run on Claude, OpenAI or a local model.
:::

## Requirements

A criterion can be a string or a structured requirement:

```ts
await expect(record).toMeetCriterion({
  criterion: 'Explains the deadline',
  reference: 'Returns are accepted within 30 days of delivery.',
  required: ['30 days'],
  prohibited: ['unlimited returns'],
});
```

| Field | Description |
| --- | --- |
| `criterion` | **Required.** What must be true, in plain language |
| `reference` | A reference answer for the judge to compare against |
| `required` | Phrases the answer must contain |
| `prohibited` | Phrases the answer must not contain |
| `actions` | Tools that must have succeeded. A pass must cite a successful event for each. |
| `critical` | In `toMeetCriterion`, one failed verdict fails the whole test, whatever `minPassRate` is, and an inconclusive verdict doesn't count as a failure. `evaluateRequirements` only returns findings, so check them yourself. In [judge tests](/guide/judge-tests), a false pass fails the case. |
| `passWhen` | What a passing answer looks like, in your words. The judge decides by it. |
| `failWhen` | What a failing answer looks like |

## Several requirements at once

```ts
import { evaluateRequirements } from 'circuit-cli/evidence';

const results = await evaluateRequirements(
  record,
  [
    { criterion: 'Explains the deadline', required: ['30 days'] },
    { criterion: 'Refund issued', actions: ['issueRefund'] },
  ],
  judge,
);
```

Each requirement is evaluated independently, with its own frozen, [redacted](/guide/redaction) evidence packet.

## Built-in judges

| Function | Runs on |
| --- | --- |
| `anthropicEvaluator({ apiKey, model })` | [Claude](/guide/judges#claude), through Anthropic's Messages API |
| `openAIEvaluator({ apiKey, model })` | [OpenAI](/guide/judges#openai-and-compatible-servers), or any OpenAI-compatible server via `baseURL` |
| `ollamaEvaluator({ model })` | A [local Ollama model](/guide/judges#a-local-judge-with-ollama), with no key |

All three use the provider's structured outputs to get a well-formed verdict, and `createEvaluator` picks one by [provider name](/guide/judges#choosing-a-provider-by-name).

::: warning Data and cost
A hosted judge sends the redacted record and the requirement to the provider, and incurs API costs. Evaluator costs are reported separately from agent costs.
:::

If you already have a judge function, wrap it as a [custom evaluator](#custom-evaluators) instead.

## Custom evaluators

An evaluator is any object with an `evaluate(evidence, criterion)` method:

```ts
import type { Evaluator } from 'circuit-cli/evidence';

const keywordJudge: Evaluator = {
  async evaluate(evidence, criterion) {
    const output = evidence.events.find((e) => e.type === 'agent.completed');
    const text = JSON.stringify(output ?? '');
    const pass = (criterion.required ?? []).every((phrase) => text.includes(phrase));
    return {
      verdict: pass ? 'pass' : 'fail',
      criterion: criterion.criterion,
      explanation: pass ? 'All required phrases present' : 'Missing a required phrase',
      evidence: output ? [{ eventId: output.id }] : [],
      evaluator: { provider: 'local', model: 'keyword-v1' },
    };
  },
};
```

### The finding it returns

| Field | Description |
| --- | --- |
| `verdict` | `'pass'`, `'fail'` or `'inconclusive'` |
| `criterion` | Must equal the requested criterion |
| `explanation` | Why |
| `evidence` | `[{ eventId, excerpt? }]` citations into the record. `eventId` can name an event or a state entry. |
| `evaluator` | `{ provider, model, version? }` |
| `judge` | Set by Circuit when a [judge](/guide/judges#findings-name-the-judge) gave the verdict: `{ name, hash }` |
| `appeal` | Set by Circuit when the verdict was [appealed](/guide/appeals#reading-the-results) or an appeal was skipped. Evaluators can't set it. |
| `usage` | Optional token and cost usage |

### The brief

The third argument, `context`, carries `brief`: the test's [task](/guide/judges#the-task-under-test) and, under a judge, the judge's instructions. The built-in judges put both in their prompt. A custom evaluator can use them or ignore them.

### Stopping a slow judge

`context.signal` aborts when the trial ends or reaches its [limit](/guide/budgets#trial-limit). Pass it to `fetch` or your SDK, so the judge stops spending. The built-in judges do this for you.

### Budgets

When a [run budget](/guide/budgets#run-budgets) is configured, an evaluator's model calls count against it. A custom evaluator that calls a model must declare `budgetAware: true` and send each request through the `context` passed as the third argument:

```ts
const judge: Evaluator = {
  budgetAware: true,
  async evaluate(evidence, criterion, context) {
    const verdict = await context!.modelCall(
      async () => {
        const response = await callMyJudge(evidence, criterion, { signal: context!.signal });
        return { value: response.finding, cost: response.cost, source: 'provider' };
      },
      0.02, // guaranteed maximum cost of this call
    );
    return verdict;
  },
};
```

An evaluator that doesn't declare `budgetAware` is blocked under a run budget, and the evaluation is inconclusive. A purely local evaluator can declare `budgetAware: true` and never call `modelCall`. Circuit always passes `context` when it runs an evaluator. Without a run budget, `modelCall` simply runs the call. The parameter is optional in the type only so evaluators can be called directly in your own tests.

### Validation

Circuit doesn't take a judge's word for it:

- A pass or fail must cite at least one event or [state entry](/guide/fixtures#checking-the-record-not-just-the-trace), and every cited ID must exist.
- An `excerpt` must actually appear in the cited event.
- The returned `criterion` must match the one asked.
- A pass must cite a successful tool event for each tool named in the requirement's `actions`, or it is downgraded to inconclusive. A state entry doesn't count as one. Circuit doesn't guess actions from the wording, so list them when the criterion is about something the agent did.

## Calibration

::: tip
[Judge tests](/guide/judge-tests) run calibration as ordinary tests over a case file, and can write calibration reports for you.
:::

Before trusting a judge, measure it against cases where you know the answer:

```ts
import { calibrate } from 'circuit-cli/evidence';

const report = await calibrate(
  [
    { record: goodRecord, requirement: { criterion: 'Explains the deadline' }, expected: 'pass' },
    { record: badRecord, requirement: { criterion: 'Explains the deadline' }, expected: 'fail' },
  ],
  judge,
  3, // repeats per case
);
```

The report shows agreement with expected verdicts, verdicts that changed between repeats, and critical disagreements. The repository's [`tests/evaluation.test.ts`](https://github.com/BrianRHenderson/circuit-cli/blob/main/tests/evaluation.test.ts) has an offline reference set.

## Comparing evaluator versions

When you change a judge's prompt or model, check that it still agrees with your reviewed cases. Calibration reports turn a calibration run into a versioned JSON file you can store and compare later, without re-running the old judge.

Give each reviewed recording a stable `id`, and use the same references for every version:

```ts
import { readFile, writeFile } from 'node:fs/promises';
import {
  createCalibrationReport,
  serializeCalibrationReport,
  parseCalibrationReport,
  compareCalibrationReports,
} from 'circuit-cli/evidence';

const references = [
  {
    id: 'refund-1',
    record,
    requirement: { criterion: 'policy', critical: true },
    expected: 'fail' as const,
  },
];

const oldReport = await createCalibrationReport(references, oldJudge, 'v1', 3);
await writeFile('calibration/v1.json', serializeCalibrationReport(oldReport));

// Later, after changing the judge:
const newReport = await createCalibrationReport(references, newJudge, 'v2', 3);
const comparison = compareCalibrationReports(
  parseCalibrationReport(await readFile('calibration/v1.json', 'utf8')),
  newReport,
);

console.log(comparison.overallDelta);
```

`createCalibrationReport(cases, evaluator, version, repeats = 2, redaction?)` runs each case `repeats` times and records, per case and criterion, the verdicts, counts of passes, fails, inconclusive results, errors, disagreements, inconsistent verdicts and critical false passes, plus hashes of the requirement and recording. Reports never include evidence, explanations or exception text.

### Reading a comparison

Deltas are **right minus left**, so a positive `criticalFalsePasses` means the new judge passes more critical cases it should fail.

| Field | Contains |
| --- | --- |
| `paired` | Each case and criterion in both reports, with both versions' results, zero-based repeat indices of critical false passes, and a `delta` of every count |
| `overallDelta` | Summed deltas across paired cases, or `null` when the reports aren't comparable |
| `added`, `removed` | Cases only in the right or left report |
| `changedCriteria`, `changedCriterionSets`, `changedExpectations` | References whose criterion definition, set of criteria or expected verdict changed |
| `recordingWarnings` | Cases whose recording hash changed |
| `unequalRepeats` | Cases run a different number of times in each report |

`overallDelta` is `null` when cases were added or removed, criteria or expectations changed, or repeat counts differ. Check those fields before drawing conclusions.

A changed recording only produces a warning, since recording hashes cover the whole execution, including IDs and timestamps. Errors are counted separately from disagreements and verdict variation.

### Redaction

Pass a [redaction](/guide/redaction) policy as the fifth argument when case IDs, criteria or evaluator labels contain sensitive values. IDs must stay unique per criterion after redaction. A policy that would merge two IDs is rejected.

## Turning it off

Set `evaluation: false` in config to forbid evaluator calls everywhere. Like `allowLive: false`, it can't be re-enabled by a narrower layer.

## Guidance

- Keep **deterministic assertions** for anything critical, especially side effects like money moving. A judge is for tone and content.
- A successful tool event only proves what the adapter reported.
- Free-form phrase matching is heuristic.
