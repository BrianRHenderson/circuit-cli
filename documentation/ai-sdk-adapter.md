# AI SDK adapter

[← Documentation home](README.md)

`circuit-cli/ai` runs a real Vercel AI SDK [`ToolLoopAgent`](https://ai-sdk.dev/docs/agents/building-agents) with a fresh model wrapper and local tool set for every execution.

## Install

The adapter's dependencies are optional peers. Install them in your project:

```sh
npm install --save-dev ai@6 @ai-sdk/provider@3 zod@4
```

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
  model.respondWithToolCall('getOrder', { id: 'ORD-123' }).respondWithText('Your order shipped.');

  const result = await run(assistant, { input: 'Where is ORD-123?' });

  expect(result).toHaveCompletedTool('getOrder');
  expect(result).toHaveStepsAtMost(2);
});
```

## Options

| Option                | Description                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `instructions`        | System instructions for the agent                                                                                        |
| `tools`               | A map of tool name to Zod object schema. Circuit supplies the implementations through `tools.mock` or `tools.intercept`. |
| `maxSteps`            | Upper bound on model steps. Exhausting it fails the execution.                                                           |
| `model`               | A V3 provider model. Required for live mode; offline runs use the scripted `model` fixture.                              |
| `temperature`, `seed` | Passed to generation                                                                                                     |
| `pricing`             | `{ perMillionInput, perMillionOutput, reference }` for cost estimates                                                    |

## What gets recorded

- User and assistant messages
- Model requests with text and part kinds, and normalized text or tool-call responses
- Tool request, start and outcome events
- The final output

Parallel tool requests share their model response as parent and have distinct operation IDs.

## Failure behavior

- Invalid arguments and unknown tools fail before local dispatch.
- Provider failures, tool failures, interruptions and exhausting `maxSteps` fail the execution.
- Provider retries are disabled, so a flaky provider shows up as a failure rather than hidden latency.
- The abort signal reaches the SDK, the provider and controlled tools.

## Limitations

- Uses non-streaming generation.
- Doesn't support provider-executed tools.
- Omits raw provider bodies, hidden reasoning and binary content.

## Live execution

```ts
import { openai } from '@ai-sdk/openai';

const live = aiAgent({
  model: openai('gpt-4.1-mini'),
  tools: { getOrder: z.object({ id: z.string() }) },
  pricing: { perMillionInput: 0.4, perMillionOutput: 1.6, reference: 'example pricing' },
});

test('live smoke', { mode: 'live' }, async ({ run, tools }) => {
  tools.intercept('getOrder', async ({ id }) => fetchOrder(id));
  const result = await run(live, { input: 'Where is ORD-123?' });
  expect(result).toHaveCompletedTool('getOrder');
});
```

Pass an explicit V3 provider model, register each real handler with `tools.intercept`, and select live mode. Circuit records the requested model, the provider-reported model ID and token totals when available. `pricing` is optional and only used to estimate cost. The model name and prices above are placeholders.
