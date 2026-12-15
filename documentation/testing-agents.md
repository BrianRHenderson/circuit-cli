# Testing agents

[← Docs home](README.md)

Circuit can run any of three kinds of agent. The more an agent reports, the more you can assert.

| Agent                                   | What Circuit sees                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| A plain function `(input) => output`    | Input, output, errors and elapsed time                                                                  |
| An adapter built with `defineAdapter`   | Everything above, plus every tool call, model call, message and memory event routed through the context |
| The [AI SDK adapter](ai-sdk-adapter.md) | A real Vercel AI SDK agent, fully instrumented                                                          |

## Plain functions

```ts
test('echoes', async ({ run }) => {
  const result = await run((text: string) => text.toUpperCase(), { input: 'hi' });
  expect(result.output).toBe('HI');
});
```

## Adapters

An adapter wraps your agent and routes its dependencies through Circuit's `ExecutionContext`. Route **every** relevant tool and model call through the context before you declare complete coverage.

```ts
import { defineAdapter } from 'circuit-cli';

const agent = defineAdapter<string, string>({
  name: 'support',
  capabilities: {
    tools: 'complete',
    models: 'unavailable',
    interceptTools: true,
    conversation: true,
    cancellation: true,
  },
  async execute(orderId, { callTool }) {
    const order = await callTool<{ eligible: boolean }>('getOrder', { orderId });
    if (!order.eligible) return 'Not eligible';
    await callTool('issueRefund', { orderId });
    return 'Refunded';
  },
});
```

### The execution context

| Member                             | Description                                                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `callTool(name, input, parentId?)` | Calls a controlled tool. `input` must be an object. Returns the tool's result.                                        |
| `callModel(prompt?, provider?)`    | Calls the model. In mock mode this consumes one scripted response.                                                    |
| `observe(event)`                   | Records a `message`, `memory.read`, `memory.write` or `output` event. Returns an event ID you can pass as `parentId`. |
| `signal`                           | An `AbortSignal` that fires on timeout or cancellation.                                                               |
| `history`                          | Prior messages in a [conversation](conversations.md).                                                                 |
| `mode`                             | `'mock'` or `'live'`.                                                                                                 |
| `lastModelEventId`                 | ID of the most recent model event, useful as a parent.                                                                |

```ts
const id = context.observe({ type: 'memory.read', name: 'customer', result: customerId });
await context.callTool('getOrders', { customerId }, id);
```

### Capabilities

Capabilities tell Circuit how much it can trust the trace. Matchers that need complete evidence, such as "this tool was **not** called", return inconclusive when coverage is incomplete.

| Group      | Keys                                                | Meaning                                    |
| ---------- | --------------------------------------------------- | ------------------------------------------ |
| Visibility | `tools`, `models`, `memory`, `messages`, `usage`    | How much of each the adapter reports       |
| Control    | `interceptTools`, `interceptModels`                 | Whether Circuit can mock or block the call |
| Features   | `conversation`, `streaming`, `cancellation`, `live` | What the adapter supports                  |

Circuit relies on accurate declarations. Direct SDK calls, network access, database writes and other code outside the controlled path remain your application's responsibility.

## Mocking tools

The test context provides a `tools` registry that is fresh for each trial.

```ts
test('retries a flaky lookup', async ({ run, tools }) => {
  tools
    .mock('getOrder', { eligible: true })
    .rejectOnce(new Error('timeout'))
    .resolveOnce({ eligible: true })
    .delay(50);
  tools.forbid('deleteAccount');

  const result = await run(agent, { input: 'ORD-1' });
  expect(result).toHaveCalledToolTimes('getOrder', 2);
});
```

| Call                                         | Effect                                                               |
| -------------------------------------------- | -------------------------------------------------------------------- |
| `tools.mock(name, value)`                    | Returns `value`, or calls it if it's a function of `(input, signal)` |
| `.resolveOnce(value)` / `.rejectOnce(error)` | Queues a one-off result in sequence                                  |
| `.resolve(value)` / `.reject(error)`         | Sets the fallback once the sequence is used up                       |
| `.delay(ms)`                                 | Adds latency                                                         |
| `tools.forbid(name)`                         | Blocks the tool in both mock and live modes for that trial           |
| `tools.intercept(name, handler)`             | Registers a real handler for live mode                               |

Unmocked and forbidden requests are recorded as **blocked** events before dispatch, so the tool never runs.

## Scripting the model

```ts
test('answers after a lookup', async ({ run, tools, model }) => {
  tools.mock('getOrder', { status: 'shipped' });
  model
    .respondWithToolCall('getOrder', { id: 'ORD-1' })
    .respondWithText('Your order shipped.', { tokens: 30 });

  const result = await run(agent, { input: 'Where is ORD-1?' });
  expect(result).toHaveModelCallsAtMost(2);
});
```

| Call                               | Scripted response                     |
| ---------------------------------- | ------------------------------------- |
| `respondWithText(text, usage?)`    | A text reply                          |
| `respondWithToolCall(name, input)` | One tool call                         |
| `respondWithToolCalls(calls)`      | Several tool calls in one reply       |
| `stream(chunks)`                   | A streamed reply, collected into text |
| `rejectOnce(error)`                | A provider failure                    |

Each `context.callModel()` consumes one response. Empty output, invalid responses, interrupted streams and exhausted scripts fail explicitly.

## Live mode

Mock mode uses only registered mocks and scripts. To call real dependencies, all of these must be true:

1. The adapter declares `capabilities.live: true`.
2. The run uses `mode: 'live'` (per run, per test, in config, or `--mode live`).
3. Live calls aren't disabled with `allowLive: false`.
4. Each tool has a handler via `tools.intercept(name, handler)`, and the model is connected with `model.connect(provider)` or a provider the adapter supplies.

A model handler returns a result and usage:

```json
{
  "result": { "type": "text", "text": "..." },
  "usage": { "tokens": 30, "cost": 0.002, "source": "provider" }
}
```

For estimated costs, also supply `pricing` and use `source: 'estimate'`. Keep amounts in one currency across a run.

## Outside Vitest

`circuit-cli` registers Vitest matchers and belongs inside test files. For scripts and other runners, use the core entry point:

```ts
import { runAgent, createEnvironment, defineAdapter } from 'circuit-cli/core';
```
