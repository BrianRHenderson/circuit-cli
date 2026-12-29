---
description: Test Vercel AI SDK ToolLoopAgent-based agents offline and live.
---

# Vercel AI SDK

`circuit-cli/ai` runs Vercel AI SDK agents with Circuit's tools and model, so you get full tool and model coverage with no adapter code. There are two ways in:

- **`wrapAiAgent`** runs the agent you ship, with its own tools and instructions. It needs your agent to take its model and tools as parameters. See [Test your existing agent](/guide/wrapping-agents#vercel-ai-sdk-agents).
- **`aiAgent`** builds a [`ToolLoopAgent`](https://ai-sdk.dev/docs/agents/building-agents) from instructions and tool schemas alone. It suits prototypes and tests of tool-use behavior when there's no agent code yet.

The rest of this page covers `aiAgent`. Failure behavior and limitations apply to both.

## Install

The AI SDK packages are optional peer dependencies.

::: code-group

```sh [npm]
npm install --save-dev ai@6 @ai-sdk/provider@3 zod@4
```

```sh [pnpm]
pnpm add --save-dev ai@6 @ai-sdk/provider@3 zod@4
```

```sh [yarn]
yarn add --dev ai@6 @ai-sdk/provider@3 zod@4
```

:::

## Offline test

```ts
import { test, expect } from 'circuit-cli';
import { aiAgent } from 'circuit-cli/ai';
import { z } from 'zod';

const assistant = aiAgent({
  instructions: 'Look up the order before answering.',
  tools: { getOrder: z.object({ id: z.string() }) },
  maxSteps: 4,
});

test('uses a lookup', async ({ run, tools, model }) => {
  tools.mock('getOrder', { status: 'shipped' });
  model
    .respondWithToolCall('getOrder', { id: 'ORD-123' })
    .respondWithText('Your order shipped.');

  const result = await run(assistant, { input: 'Where is ORD-123?' });

  expect(result).toHaveCompletedTool('getOrder');
  expect(result).toHaveModelCallsAtMost(2);
  expect(result.output).toBe('Your order shipped.');
});
```

Tools are declared as Zod object schemas. Circuit supplies their behavior through `tools.mock` (or `tools.intercept` in live mode), and the scripted `model` drives the loop.

## Options

| Option | Type | Description |
| --- | --- | --- |
| `instructions` | `string` | System instructions |
| `tools` | `Record<string, ZodObject>` | Tool names and input schemas |
| `maxSteps` | `number` | Upper bound on model steps. Exhausting it fails the run. |
| `model` | `LanguageModelV3` | A provider model, required for live mode |
| `temperature` | `number` | Passed to generation |
| `seed` | `number` | Passed to generation |
| `pricing` | `{ perMillionInput, perMillionOutput, reference }` | Enables cost estimates |
| `maxModelCallCost` | `number` | The highest cost of one model call. Lets [parallel calls](/guide/budgets#how-enforcement-works) overlap under a `cost` limit, and is what a call without a reported cost counts as in a [run budget](/guide/budgets#what-a-call-costs) |

## What gets recorded

- user and assistant messages
- every model request, with its text and part kinds, and the normalized response
- tool request, start and outcome events
- the final output

Parallel tool calls share their model response as parent and get distinct operation IDs, so `toHaveCalledToolsInOrder(…, 'completion')` works as expected.

## Failure behavior

| Situation | Result |
| --- | --- |
| Invalid tool arguments or unknown tool | Fails before the tool runs |
| Provider error | Rejects the run. A network failure or an HTTP 429 or 5xx is an [infrastructure error](/reference/errors#executionerror), which Circuit's `retries` cover; any other provider error fails the trial. **The SDK's own retries are disabled**, so flakiness is visible. |
| Tool failure or interruption | Fails the run |
| `maxSteps` exhausted | Fails the run |
| Abort or timeout | The signal reaches the SDK, the provider and every controlled tool |

## Limitations

- Non-streaming generation only.
- Provider-executed tools aren't supported. When the provider reports tool activity, tool coverage drops to `partial` even if the agent catches the error. A check that needs to rule out a tool call is then inconclusive.
- Raw provider bodies, hidden reasoning and binary content are not recorded.

## Live runs

```ts
import { openai } from '@ai-sdk/openai';

const live = aiAgent({
  model: openai(process.env.CIRCUIT_LIVE_MODEL!),
  tools: { getOrder: z.object({ id: z.string() }) },
  maxSteps: 4,
  pricing: { perMillionInput: 0.4, perMillionOutput: 1.6, reference: 'provider price list, Dec 2026' },
});

test('live smoke', { mode: 'live', trials: 3 }, async ({ run, tools }) => {
  tools.intercept('getOrder', async ({ id }) => ({ id, status: 'shipped' }));
  const result = await run(live, { input: 'Where is ORD-123?' });
  expect(result).toHaveCompletedTool('getOrder');
});
```

Circuit records the requested model, the provider-reported model ID and token totals when the provider exposes them. With `pricing`, it also estimates cost. The prices above are placeholders, so use your provider's.

See [Live mode](/guide/live-mode) for the safety rules.
