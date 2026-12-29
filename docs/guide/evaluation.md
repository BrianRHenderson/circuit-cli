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

Each requirement is evaluated independently, with its own frozen, [redacted](/guide/redaction) evidence packet. Four run at once. Change that with `concurrency` in the last argument: `evaluateRequirements(record, criteria, judge, redaction, { concurrency: 1 })`. After a judge call fails, no other requirement starts.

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
| `taskFingerprint` | Set by Circuit in the report when `toMeetCriterion` or `test.judge` asked: `{ hash, redacted? }`, for the test's [task](/guide/judges#the-task-under-test). `hash` is `null` without a task, and `redacted` is `true` when redaction changed it. Evaluators can't set it. |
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
      0.02, // what this call counts as if `cost` is missing
    );
    return verdict;
  },
};
```

An evaluator that doesn't declare `budgetAware` is blocked under a run budget, and the evaluation is inconclusive. A purely local evaluator can declare `budgetAware: true` and never call `modelCall`. Circuit always passes `context` when it runs an evaluator. Without a run budget, `modelCall` simply runs the call. The parameter is optional in the type only so evaluators can be called directly in your own tests.

### Validation

Circuit doesn't take a judge's word for it:

- A pass or fail must cite at least one event or [state entry](/guide/fixtures#checking-the-record-not-just-the-trace), and every cited ID must exist.
- An `excerpt` must actually appear in the cited event or state entry, as plain text or as JSON.
- A pass must cite a successful tool event for each tool named in the requirement's `actions`, or it is downgraded to inconclusive. A state entry doesn't count as one. Circuit doesn't guess actions from the wording, so list them when the criterion is about something the agent did.

A verdict with a citation that doesn't hold becomes inconclusive, and its explanation names the problem. A finding with missing or unknown fields, or with another `criterion` than the one asked, is an error, because the evaluator's code has to change.

## Checking a judge

Before you trust a judge, measure it against outputs whose verdict you know. [Judge tests](/guide/judge-tests) do that. Each reviewed case is a test that passes when the judge gives the expected verdict. They work for any judge from `defineJudge`, which can wrap a [custom evaluator](#custom-evaluators).

## Turning it off

Set `evaluation: false` in config to disable Circuit evaluations in trials. This includes direct calls to `evaluate` and `evaluateRequirements`, which also inherit trial redaction rules, the task, cancellation and the run budget. Outside a Circuit trial, callers supply their own options. Like `allowLive: false`, it can't be re-enabled by a narrower layer.

## Guidance

- Keep **deterministic assertions** for anything critical, especially side effects like money moving. A judge is for tone and content.
- A successful tool event only proves what the adapter reported.
- Free-form phrase matching is heuristic.
