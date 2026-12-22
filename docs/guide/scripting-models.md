---
description: Script model responses for deterministic offline tests.
---

# Scripting models

The `model` fixture is a queue of scripted responses. Each `context.callModel()` in mock mode consumes the next one.

```ts
test('looks up, then answers', async ({ run, tools, model }) => {
  tools.mock('getOrder', { status: 'shipped' });
  model
    .respondWithToolCall('getOrder', { id: 'ORD-1' })
    .respondWithText('Your order shipped.', { tokens: 42 });

  const record = await run(agent, { input: 'Where is ORD-1?' });

  expect(record).toHaveModelCallsAtMost(2);
  expect(record.output).toBe('Your order shipped.');
});
```

## Responses

| Method | Scripted response |
| --- | --- |
| `respondWithText(text, usage?)` | `{ type: 'text', text }` |
| `respondWithToolCall(name, input)` | `{ type: 'tool_call', name, input }` |
| `respondWithToolCalls(calls)` | `{ type: 'tool_calls', calls }`, for parallel tool calls |
| `respond(result, usage?)` | Any valid `ModelResponse`, such as `{ type: 'tool_calls', text: 'Let me check.', calls }` for text next to tool calls |
| `respond((input, signal) => result, usage?)` | A `ModelResponse` built from the call's input. It answers one call, like any other reply. |
| `stream(chunks)` | Collects an iterable or async iterable of strings into a text response |
| `rejectOnce(error)` | A provider failure |

All methods return the controller, so they chain.

## Usage and cost

Pass usage to make token and cost matchers decisive:

```ts
model.respondWithText('Done.', { tokens: 120, cost: 0.0004, source: 'provider' });
```

| Field | Description |
| --- | --- |
| `tokens` | Total tokens for the call |
| `cost` | Cost in your chosen currency. Requires `source`. |
| `source` | `'provider'` (reported) or `'estimate'` (computed) |
| `pricing` | Required when `source` is `'estimate'`: a description of the price used |
| `model`, `version` | Model identity for the record |

::: info Unknown is not zero
If any model call in a run lacks usage, the run's token or cost total is `null`, and limit matchers like `toHaveTotalTokensAtMost` return inconclusive.
:::

## Strictness

Scripts fail loudly rather than guessing:

- An **exhausted script** fails the call: `No scripted model response remains; live fallback is disabled.`
- **Empty text**, invalid tool-call shapes and non-object tool arguments fail validation.
- **Interrupted streams** fail.

This keeps tests deterministic. If your agent makes one more model call than you expected, you find out immediately.

### Unused replies

When a trial ends with replies left over, the agent often stopped early or took another path. The report says so, also for one-time tool results from `resolveOnce` and `rejectOnce`:

```text
NOTE unused scripted replies: 1 model reply, 1 for tool getOrder
```

The JSON report has them as `unusedScripts` on each trial. They don't change the verdict unless you set `strictScripts: true` in the config, a suite or a test. The trial then fails. Fallback results, such as `tools.mock('getOrder', value)`, are never counted, and neither is an attempt with a live run, because live runs don't use scripts.

## Simulating provider errors

```ts
model
  .rejectOnce(new Error('rate limited'))
  .respondWithText('Recovered.');
```

To have Circuit [retry](/guide/trials#retries) a trial on infrastructure trouble, throw an `InfrastructureError` instead, or an error with an HTTP 429 or 5xx `status`, as a provider SDK would.
