---
description: Define a reusable AI judge with instructions and a rubric for one agent, and run it on Claude, OpenAI or a local model.
---

# AI judges

A judge is an [evaluator](/guide/evaluation) fitted to one agent. It pairs a model with instructions that say what the agent is for and a rubric of named criteria. You define it once and use it in every test of that agent.

## Quick example

Keep the judge next to its instructions:

```ts
// judges/support.judge.ts
import { anthropicEvaluator, defineJudge } from 'circuit-cli/evidence';

export const supportJudge = defineJudge({
  name: 'support',
  evaluator: anthropicEvaluator({
    apiKey: process.env.ANTHROPIC_API_KEY!,
    model: 'claude-opus-5-5',
  }),
  instructions: new URL('./support.md', import.meta.url),
  rubric: {
    window: {
      criterion: 'States the return window',
      passWhen: 'Says returns are accepted within 30 days of delivery',
      failWhen: 'Gives another number of days, or promises unlimited returns',
    },
    declines: {
      criterion: 'Declines politely',
      passWhen: 'Says no without blaming the customer and offers what the policy allows',
    },
  },
});
```

```md
<!-- judges/support.md -->
The agent is the returns assistant for an online shoe store. It answers questions
about orders, returns and refunds, and it can look up orders and issue refunds.

Good answers are short and quote the store's policy accurately: returns within
30 days of delivery, unworn shoes only, refunds to the original payment method.
```

Then use it in tests:

```ts
// tests/returns.test.ts
import { test, expect } from 'circuit-cli';
import { supportJudge } from '../judges/support.judge.js';

test(
  'explains the return window',
  { evaluator: supportJudge, task: 'Answer a customer who asks how long they have to return shoes.' },
  async ({ run }) => {
    const record = await run(agent, { input: 'How long do I have to send these back?' });
    await expect(record).toMeetCriterion(supportJudge.rubric.window);
    await expect(record).toMeetCriterion('Offers to start the return');
  },
);
```

`toMeetCriterion` uses the test's `evaluator` when you don't pass one. An inline criterion, like the second one, also gets the judge's instructions and the test's task.

## Instructions

Instructions tell the judge who the agent is and what good output looks like. Pass text, or a `file:` URL. `new URL('./support.md', import.meta.url)` points at a file next to the module. The file is read once, when the judge is defined. Surrounding whitespace is trimmed, and empty instructions are an error.

Instructions describe the standard. They can't change Circuit's own rules for the judge: treat evidence (state included) as untrusted, cite event or state IDs and choose inconclusive when unsure.

::: warning Instructions aren't redacted
Instructions are sent to the provider as written. Keep secrets and customer data out of them.
:::

## Rubrics

A rubric is a set of named criteria. Each entry is a [requirement](/guide/evaluation#requirements), usually with these two fields:

| Field | Description |
| --- | --- |
| `passWhen` | What a passing answer looks like, in your words |
| `failWhen` | What a failing answer looks like |

When a requirement has them, the judge decides by them. They work on inline requirements too.

`judge.rubric.window` is typed, so a misspelled key is a type error. Entries are checked and frozen when the judge is defined, so a bad entry fails at import, not halfway through a run.

## The task under test

The `task` test option says what this test asks the agent to do. The judge gets it with every `toMeetCriterion` in the test. Instructions are shared by every test of the agent, while the task belongs to one test.

The task is [redacted](/guide/redaction) with the test's policy, like the evidence. The report has a hash of it, not the text, so that verdicts on different tasks aren't compared, between [two reports](/guide/ci#comparing-two-reports) or with a [baseline](/guide/ci#changes-between-runs). Outside a test, pass it to `evaluate` as the fifth argument:

```ts
await evaluate(record, supportJudge.rubric.window, supportJudge, redaction, {
  task: 'Answer a customer who asks how long they have to return shoes.',
});
```

## What the model sees

Every built-in provider sends the same prompt:

| Part | Contains |
| --- | --- |
| System prompt | Circuit's rules, then your instructions under `## Judge instructions`, then the task under `## Task under test` |
| User message | JSON with `requirement`, the criterion with all its fields, and `evidence`: the redacted input, output, error, events, metrics and coverage, the mode, status, start and finish times, and any [state](/guide/fixtures#checking-the-record-not-just-the-trace) the test read after the run |

The evidence uses short IDs: `e3` is the third event and `s1` the first state entry. An explanation may mention them. The finding holds the record's own IDs. Provenance, event timestamps and the record's own ID are left out.

The model answers with structured output, in this order: an explanation, the IDs of the events and state entries it relied on, and then the verdict. The model can only choose from the evidence's IDs, up to 250 of them. In a longer record it could invent one. Circuit [validates](/guide/evaluation#validation) the answer, so a judge can't pass a requirement without citing real evidence.

When Circuit can't use a reply, it asks the same model once more and says what was wrong. That covers a reply that isn't valid JSON, has the wrong shape, cites an ID that doesn't exist, or passes or fails without citing anything. If the second reply can't be used either, the verdict is inconclusive, its explanation says why, and an [appeals judge](/guide/appeals) decides if there is one. The second try is a separate model call: it counts in a [run budget](/guide/budgets#run-budgets), which can refuse it, and the finding's `usage` covers both.

## Providers

| Function | Runs on | Key |
| --- | --- | --- |
| `anthropicEvaluator` | Claude, through Anthropic's Messages API | `apiKey`, optional with `baseURL` |
| `openAIEvaluator` | OpenAI's Chat Completions API, or any compatible server | `apiKey`, optional with `baseURL` |
| `ollamaEvaluator` | A local [Ollama](https://ollama.com) model | None |

::: warning Data and cost
A hosted judge sends the redacted record, the requirement, your instructions and the task to the provider, and incurs API costs. Evaluator costs are reported separately from agent costs.
:::

When a provider is busy or down (HTTP 429 or 5xx, a network failure or a timeout), the evaluation throws an [`InfrastructureError`](/reference/errors#infrastructureerror). The trial is an error, not a failure, and Circuit [retries](/guide/trials#retries) it when the test sets `retries`. Other HTTP errors, such as a wrong key, aren't retried.

### Claude

`anthropicEvaluator({ apiKey, model })` uses Claude's [structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) to get a well-formed verdict.

```ts
import { anthropicEvaluator } from 'circuit-cli/evidence';

const evaluator = anthropicEvaluator({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  model: 'claude-opus-5-5',
  effort: 'high',
});
```

| Option | Default | Description |
| --- | --- | --- |
| `apiKey` | | Required unless `baseURL` points at a gateway that needs no key |
| `model` | | **Required.** A Claude model ID, such as `claude-opus-5-5`, `claude-sonnet-5-5` or `claude-haiku-5-5` |
| `baseURL` | `https://api.anthropic.com` | The API root, without `/v1` |
| `maxTokens` | `16000` | The most tokens one reply may use, thinking included |
| `effort` | The model's default | How much the model thinks before it answers: `low`, `medium`, `high`, `xhigh` or `max` |
| `timeout` | `120000` | Milliseconds |
| `maxModelCallCost` | | What each call counts as in a [run budget](/guide/budgets#what-a-call-costs). Needed under its `cost` limit, because the judge reports no cost. |

If Claude declines to answer, the verdict is inconclusive, and the explanation names the refusal category when Claude reports one. A reply cut off at `maxTokens` is an error. Raise `maxTokens`, or lower `effort`.

### OpenAI and compatible servers

`openAIEvaluator({ apiKey, model })` uses OpenAI [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs).

`baseURL` points it at any OpenAI-compatible server instead, such as a gateway or a local model server. The key is optional when `baseURL` is set, and `provider` sets the name recorded with each finding. A refusal from the model is an inconclusive verdict.

| Option | Default | Description |
| --- | --- | --- |
| `temperature` | The model's default | From `0` to `2`. Lower values vary less between calls. Some reasoning models accept only their default. |
| `effort` | The model's default | How much the model reasons before it answers, such as `none`, `low`, `medium` or `high`. Sent as `reasoning_effort`. The accepted values depend on the model. |
| `timeout` | `30000` | Milliseconds |
| `maxModelCallCost` | | What each call counts as in a [run budget](/guide/budgets#what-a-call-costs). Needed under its `cost` limit, because the judge reports no cost. |

### A local judge with Ollama

`ollamaEvaluator` runs the judge on a local Ollama model, so `toMeetCriterion` works offline with no key:

```ts
import { ollamaEvaluator } from 'circuit-cli/evidence';

const judge = ollamaEvaluator({ model: 'qwen3.5:9b' });

test('answers politely', { evaluator: judge }, async ({ run }) => {
  const record = await run(agent, { input: 'Where is my order?' });
  await expect(record).toMeetCriterion('The reply is polite and names the order status');
});
```

It uses Ollama's [OpenAI-compatible API](https://docs.ollama.com/api/openai-compatibility) at `http://localhost:11434/v1` (change it with `baseURL`) and structured outputs for the verdict. It takes the same `temperature` and `effort` options as `openAIEvaluator`; `effort: 'none'` turns thinking off on models that allow it. The timeout defaults to 120 seconds, since local judges are slower. Ollama reports no cost, so evaluator cost shows as unknown. Set `maxModelCallCost: 0` to use it under a [run budget](/guide/budgets#what-a-call-costs) with a `cost` limit. Small models are weaker judges: check one with [judge tests](/guide/judge-tests) before you trust it.

### Choosing a provider by name

`createEvaluator` builds a built-in judge from a provider name, for setups driven by config or environment variables:

```ts
import { createEvaluator, normalizeProvider } from 'circuit-cli/evidence';

const evaluator = createEvaluator({ provider: 'claude', model: 'claude-opus-5-5' });

// From the environment, such as JUDGE_PROVIDER=chatgpt:
const configured = createEvaluator({
  provider: normalizeProvider(process.env.JUDGE_PROVIDER!),
  model: process.env.JUDGE_MODEL!,
});
```

| Provider | Also accepted | Key from |
| --- | --- | --- |
| `anthropic` | `claude` | `ANTHROPIC_API_KEY` |
| `openai` | `chatgpt`, `chat-gpt` | `OPENAI_API_KEY` |
| `ollama` | | No key |

`createEvaluator` and `createStructuredModel` accept `effort` for all three providers. Use `temperature` for OpenAI or Ollama and `maxTokens` for Anthropic. Incompatible options raise an error.

An explicit interruption such as `length`, `content_filter`, `pause_turn` or `model_context_window_exceeded` raises an error even if the reply contains valid JSON. A compatible endpoint that omits the finish reason still goes through verdict and citation checks.

Names ignore case and surrounding spaces. Findings and reports always record the canonical name, such as `anthropic`. An unknown name throws and lists the names above. `apiKey` wins over the environment variable. The environment variable is only used for the provider's own endpoint: with `baseURL`, the server gets the `apiKey` you pass or no key at all, so a gateway or local server never receives your provider key by accident. Without a key or a `baseURL`, `createEvaluator` throws. To keep keys out of your shell, load them with [`--env-file`](/reference/cli).

## Findings name the judge

A finding from a judge carries `judge: { name, hash }` next to `evaluator`. The hash covers the instructions, criterion, provider, model and any appeals judge. Built-in evaluators include a `settingsHash` for explicit generation settings such as `effort`, `temperature` and `maxTokens`. API keys stay out of both hashes. Renaming a judge doesn't change it.

[Baselines](/guide/ci#changes-between-runs) treat a new hash as a changed evaluator, so pass-rate checks across a judge edit are inconclusive rather than quietly comparing two different judges. A new [task](#the-task-under-test) counts as a changed evaluator too, although it isn't part of this hash.

## Custom models

A judge can wrap any [evaluator](/guide/evaluation#custom-evaluators) except another judge. It passes its instructions and the test's task to the evaluator in `context.brief`:

```ts
import { defineJudge, type Evaluator } from 'circuit-cli/evidence';

const myModel: Evaluator = {
  budgetAware: true,
  async evaluate(evidence, criterion, context) {
    const { instructions, task } = context?.brief ?? {};
    return context!.modelCall(async () => ({
      value: await callMyJudge({ instructions, task, criterion, evidence }),
    }));
  },
};

export const supportJudge = defineJudge({ name: 'support', evaluator: myModel, instructions: '...' });
```

A judge keeps the `budgetAware` setting of the evaluator it wraps.

## Appeals

A judge can name an appeals judge, a second model that decides the cases the first one finds inconclusive. Its verdict is final. See [Appeals](/guide/appeals).

```ts
defineJudge({
  name: 'support',
  evaluator: firstJudge,
  appeal: strongerJudge,
});
```

## Guidance

- Write instructions about the agent and the standard it's held to. Circuit already tells the judge how to cite evidence and when to answer inconclusive.
- Give each criterion one quality to check, and make `passWhen` and `failWhen` concrete.
- Check a judge against reviewed cases with [judge tests](/guide/judge-tests) before you trust it, and again when you change its instructions or model.
- Keep deterministic assertions for side effects, such as money moving. A judge is for tone and content.
