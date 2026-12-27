---
description: Run plain functions and adapters, and use the execution context.
---

# Running agents

The `run` fixture executes an agent once and returns its [execution record](/guide/execution-records). An agent is either a plain function or an adapter.

```ts
test('example', async ({ run }) => {
  const record = await run(agent, { input: 'hello' });
});
```

## Plain functions

Any function from input to output, sync or async, is an agent.

```ts
test('uppercases', async ({ run }) => {
  const record = await run(async (text: string) => text.toUpperCase(), { input: 'hi' });
  expect(record.output).toBe('HI');
});
```

The agent gets its own copy of the input on every run, so changing it doesn't affect a later trial or the object your test holds.

Circuit sees the input, output, errors and elapsed time. It sees nothing inside the function, so tool and model matchers return [inconclusive](/guide/concepts#verdicts) for anything they can't prove.

## Adapters

Use `defineAdapter` to give Circuit visibility and control.

```ts
import { defineAdapter } from 'circuit-cli';

export const supportAgent = defineAdapter<string, string>({
  name: 'support',
  capabilities: {
    tools: 'complete',
    models: 'complete',
    interceptTools: true,
    interceptModels: true,
    conversation: true,
    cancellation: true,
  },
  async execute(question, { callModel, callTool, signal }) {
    const reply = await callModel({ question });
    if (reply.type === 'tool_call') {
      const result = await callTool(reply.name, reply.input);
      return JSON.stringify(result);
    }
    return reply.type === 'text' ? reply.text : 'No answer';
  },
});
```

::: tip Wrapping an existing agent
You don't rewrite your agent. Have it take its model and tools as parameters, then pass Circuit's in the test. [Test your existing agent](/guide/wrapping-agents) shows the change for AI SDK agents, hand-written loops and single prompts.
:::

### Adapter fields

| Field | Type | Description |
| --- | --- | --- |
| `name` | `string` | Recorded as `provenance.adapter` |
| `capabilities` | `Capabilities` | What the adapter observes and controls. See below. |
| `metadata` | `Partial<Metadata>` | Optional extra provenance, such as `requestedModel` or `promptHash` |
| `maxModelCallCost` | `number` | The highest cost of one model call. Under a `cost` limit, it lets [parallel calls](/guide/budgets#how-enforcement-works) overlap. A [run budget](/guide/budgets#what-a-call-costs) counts it for a call that reports no cost. |
| `isInfrastructure` | `(error) => boolean \| undefined` | Optional. Says whether an error is an [outage](/guide/live-mode#when-the-provider-is-down), which is retried instead of failing the trial. `undefined` keeps the default |
| `execute` | `(input, context) => Output` | Runs the agent once |

### Capabilities

| Key | Values | Meaning |
| --- | --- | --- |
| `tools` | `'complete' \| 'partial' \| 'unavailable'` | **Required.** How many tool calls go through the context |
| `models` | `'complete' \| 'partial' \| 'unavailable'` | **Required.** How many model calls go through the context |
| `memory`, `messages`, `usage` | same | Optional visibility of memory, messages and token usage |
| `interceptTools`, `interceptModels` | `boolean` | Circuit can mock or block these calls |
| `conversation` | `boolean` | Supports multi-turn [conversations](/guide/conversations) |
| `streaming` | `boolean` | Supports streamed model responses |
| `cancellation` | `boolean` | Stops when `signal` aborts |
| `live` | `boolean` | May run in [live mode](/guide/live-mode) |

Circuit relies on these declarations being accurate. Use [adapter conformance checks](/guide/adapter-conformance) to verify them.

### The `'controlled'` shorthand

When every tool and model call goes through the context, write `capabilities: 'controlled'`. It means `{ tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true }`. To add keys, spread the exported constant:

```ts
import { controlled, defineAdapter } from 'circuit-cli';

const agent = defineAdapter({
  name: 'support',
  capabilities: { ...controlled, conversation: true, cancellation: true },
  async execute(question, { callModel, callTool }) {
    // …
  },
});
```

`complete` is a claim Circuit trusts, so the shorthand is only right when nothing bypasses the context.

## The execution context

The second argument to `execute`.

### `callTool(name, input, parentId?)`

Calls a controlled tool and resolves with its result. `input` must be a plain object. In mock mode the result comes from [`tools.mock`](/guide/mocking-tools); in live mode, from `tools.intercept`. Pass `parentId` to link the call to an earlier event.

### `callModel(input?, provider?, onUsage?)`

The optional synchronous `onUsage` callback receives a read-only usage object for the successful reply after budget accounting. Leave it out to receive just the usual response. With `defineModelCall`, [read usage in the parser](/guide/live-mode#pass-usage-to-your-application).

Calls the model and resolves with a normalized response:

```ts
type ModelResponse =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; input: Record<string, unknown> }
  | { type: 'tool_calls'; text?: string; calls: { name: string; input: Record<string, unknown> }[] };
```

In mock mode this consumes one [scripted response](/guide/scripting-models). In live mode it uses `provider` if given, otherwise the provider connected with `model.connect`.

### `observe(event)`

Records an event Circuit can't see on its own. Returns the new event's ID.

```ts
const memoryId = context.observe({ type: 'memory.read', name: 'customer', result: { id: 'C-9' } });
await context.callTool('getOrders', { customerId: 'C-9' }, memoryId);

context.observe({ type: 'message', message: { role: 'assistant', content: 'Looking that up…' } });
```

Supported types are `message`, `memory.read`, `memory.write` and `output`.

### Other members

| Member | Description |
| --- | --- |
| `signal` | `AbortSignal` that fires on timeout or cancellation. Pass it to anything that accepts one. |
| `history` | Prior messages in a conversation |
| `mode` | `'mock'` or `'live'` |
| `lastModelEventId` | ID of the most recent model event, handy as a `parentId` |
| `fault(error)` | Fails the execution with a `harness` error, even if the agent catches what follows. For a wrapper that has to stop a call Circuit can't control. |

## Run options

The second argument to `run`.

| Option | Type | Description |
| --- | --- | --- |
| `input` | `I` | **Required.** Passed to the agent. Must be plain JSON. |
| `mode` | `'mock' \| 'live'` | Overrides the configured mode for this run |
| `timeout` | `number` | Milliseconds before the run is aborted |
| `budget` | `{ modelCalls?, cost? }` | Per-run [budget](/guide/budgets), combined with configured limits |
| `history` | `Message[]` | Seed messages |
| `metadata` | `Partial<Metadata>` | Extra provenance for the record |
| `signal` | `AbortSignal` | Cancel the run from outside |
| `state` | `(signal) => Record<string, unknown>`, may be `async` | Reads what the agent was meant to change, after it completes or fails (not after a timeout or cancellation). Each key becomes a [state entry](/guide/fixtures#checking-the-record-not-just-the-trace) on the record. |

## Failures

If the agent throws, times out or is cancelled, `run` rejects with an `ExecutionError`. The failed record is still available:

```ts
import { ExecutionError } from 'circuit-cli';

try {
  await run(agent, { input: 'bad' });
} catch (error) {
  if (error instanceof ExecutionError) {
    expect(error.execution.status).toBe('failed');
  }
}
```

Left uncaught, it fails the trial when the agent itself threw, timed out or ran out of budget, and errors it when the harness broke (an `InfrastructureError`, or cancellation from outside). See [How errors map to verdicts](/reference/errors#how-errors-map-to-verdicts).

## Running outside Vitest

The main `circuit-cli` entry registers Vitest matchers and should only be imported in test files. For scripts and other runners, use `circuit-cli/core`:

```ts
import { runAgent, createEnvironment } from 'circuit-cli/core';

const env = createEnvironment();
env.tools.mock('getOrder', { eligible: true });

const record = await runAgent(agent, { input: 'ORD-1' }, env);
console.log(record.metrics);
```
