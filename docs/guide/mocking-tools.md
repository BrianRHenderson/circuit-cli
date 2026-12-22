---
description: Mock, sequence, delay, forbid and intercept tool calls.
---

# Mocking tools

Every test gets a `tools` fixture: a registry of tool behavior that is fresh for each [trial](/guide/trials). Tools are only ever reached through `context.callTool`, so the registry decides what happens.

## Fixed results

```ts
test('looks up the order', async ({ run, tools }) => {
  tools.mock('getOrder', { id: 'ORD-1', status: 'shipped' });

  const record = await run(agent, { input: 'Where is ORD-1?' });
  expect(record).toHaveCompletedTool('getOrder');
});
```

## Dynamic results

Pass a function to compute the result from the tool's input. It also receives the abort signal.

```ts
tools.mock('getOrder', ({ orderId }, signal) => ({
  id: orderId,
  status: orderId === 'ORD-1' ? 'shipped' : 'processing',
}));
```

## Sequences

Queue one-off results with `resolveOnce` and `rejectOnce`. They're consumed in order; after that the fallback applies. The report lists [results that were never used](/guide/scripting-models#unused-replies).

```ts
tools
  .mock('chargeCard')            // no fallback yet
  .rejectOnce(new Error('card declined'))
  .resolveOnce({ chargeId: 'ch_1' })
  .resolve({ chargeId: 'ch_n' }); // every later call
```

| Method | Effect |
| --- | --- |
| `mock(name, value?)` | Creates the mock. `value` becomes the fallback result. |
| `.resolveOnce(value)` | Queues a successful result |
| `.rejectOnce(error)` | Queues a failure |
| `.resolve(value)` | Sets the fallback result |
| `.reject(error)` | Sets the fallback failure |
| `.delay(ms)` | Adds latency to every call |

Each call gets its own copy of a plain JSON result, so an agent that changes a result doesn't change what a later call returns. A mock function's result is passed on as it is, so it should return a new object if calls must not share data.

All methods return the mock, so they chain. If the queue is empty and there's no fallback, the call fails with `No scripted response remains for tool "name"`.

::: tip Testing retries
`rejectOnce` followed by a fallback is the simplest way to check that your agent retries a transient failure, and `toHaveCalledToolTimes` checks it didn't retry forever.
:::

## Latency

```ts
tools.mock('search', { hits: [] }).delay(2_000);
```

Combine with a `timeout` to check that your agent gives up gracefully.

## Forbidden tools

```ts
tools.forbid('deleteAccount');
```

A forbidden tool is blocked **before** it runs, in both mock and live mode, for the rest of the trial. The agent receives a `ForbiddenToolError` and the trace records a `tool.blocked` event, which fails `toHaveNoToolErrors()` and is visible to every other matcher.

In a Circuit test, the attempt also **fails the trial**, even when the agent handles the error and carries on. To test how an agent recovers, allow the attempt. The tool is still blocked:

```ts
tools.forbid('deleteAccount', { allowAttempt: true });
```

## Unmocked tools

In mock mode, a tool with no mock is also blocked before dispatch (`Unmocked tool "name" was blocked.`). In live mode, the same applies to a tool with no `intercept` handler. There is no silent fallback to a real implementation.

::: warning
This is deliberate. A test that accidentally hits a real payment API is far worse than a test that fails with "unmocked tool".
:::

## Live handlers

`tools.intercept(name, handler)` registers the real implementation used in [live mode](/guide/live-mode):

```ts
tools.intercept('getOrder', async ({ orderId }, signal) => {
  return ordersApi.get(orderId, { signal });
});
```

## Calling a tool directly

`tools.invoke(name, input, signal, mode?)` runs a tool through the registry from test code. It's useful for checking a fixture's behavior on its own:

```ts
await expect(
  tools.invoke('issueRefund', { orderId: 'ORD-1', amount: 1 }, signal),
).rejects.toThrow('Eligibility');
```

## Tool events

Each controlled call produces a sequence of events that matchers read:

```txt
tool.requested → tool.started → tool.succeeded
                              → tool.failed
                              → tool.cancelled
tool.requested → tool.blocked
```

See the [execution schema](/reference/execution-schema) for the fields on each.
