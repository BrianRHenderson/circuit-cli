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
  await expect(record).toSatisfy('Explains that returns are accepted within 30 days');
});
```

`toSatisfy(criterion, evaluator?)` uses the evaluator you pass, or the test's `evaluator` option.

## Requirements

A criterion can be a string or a structured requirement:

```ts
await expect(record).toSatisfy({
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
| `critical` | Marks the requirement as critical |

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

## The OpenAI evaluator

`openAIEvaluator({ apiKey, model })` uses OpenAI [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs) to get a well-formed verdict.

::: warning Data and cost
Calling it sends the redacted record and the requirement to OpenAI, and incurs API costs. Evaluator costs are reported separately from agent costs.
:::

`baseURL` points it at any OpenAI-compatible server instead, such as a gateway or a local model server. The key is optional when `baseURL` is set, and `provider` sets the name recorded with each finding.

## A local judge with Ollama

`ollamaEvaluator` runs the judge on a local [Ollama](https://ollama.com) model, so `toSatisfy` works offline with no key:

```ts
import { ollamaEvaluator } from 'circuit-cli/evidence';

const judge = ollamaEvaluator({ model: 'qwen3.5:9b' });

test('answers politely', { evaluator: judge }, async ({ run }) => {
  const record = await run(agent, { input: 'Where is my order?' });
  await expect(record).toSatisfy('The reply is polite and names the order status');
});
```

It uses Ollama's [OpenAI-compatible API](https://docs.ollama.com/api/openai-compatibility) at `http://localhost:11434/v1` (change it with `baseURL`) and structured outputs for the verdict. The timeout defaults to 120 seconds, since local judges are slower. Ollama reports no cost, so evaluator cost shows as unknown. Small models are weaker judges: [calibrate](#calibration) one against reference cases before you trust it.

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
| `evidence` | `[{ eventId, excerpt? }]` citations into the record |
| `evaluator` | `{ provider, model, version? }` |
| `usage` | Optional token and cost usage |

### Budgets

When a [run budget](/guide/budgets#run-budgets) is configured, an evaluator's model calls count against it. A custom evaluator that calls a model must declare `budgetAware: true` and send each request through the `context` passed as the third argument:

```ts
const judge: Evaluator = {
  budgetAware: true,
  async evaluate(evidence, criterion, context) {
    const verdict = await context!.modelCall(
      async () => {
        const response = await callMyJudge(evidence, criterion);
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

- A pass or fail must cite at least one event, and every cited ID must exist.
- An `excerpt` must actually appear in the cited event.
- The returned `criterion` must match the one asked.
- A **pass that claims an action**, such as "refund issued", without citing a successful tool event is downgraded to inconclusive. The same applies to each tool named in `actions`.

## Calibration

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
