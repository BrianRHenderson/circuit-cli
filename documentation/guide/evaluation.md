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

## Turning it off

Set `evaluation: false` in config to forbid evaluator calls everywhere. Like `allowLive: false`, it can't be re-enabled by a narrower layer.

## Guidance

- Keep **deterministic assertions** for anything critical, especially side effects like money moving. A judge is for tone and content.
- A successful tool event only proves what the adapter reported.
- Free-form phrase matching is heuristic.
