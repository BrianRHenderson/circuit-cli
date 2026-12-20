---
description: Per-trial setup and guaranteed cleanup for stores, servers and other resources.
---

# Fixtures and cleanup

Agents touch state: databases, queues, caches, files. Each trial needs a clean copy, and that copy must be torn down even when the trial fails or times out.

## `onCleanup`

Register cleanup **immediately** after acquiring a resource:

```ts
test('writes a ticket', { trials: 5 }, async ({ run, tools, onCleanup }) => {
  const db = await createTempDatabase();
  onCleanup(() => db.drop());

  tools.mock('createTicket', (input) => db.tickets.insert(input));

  const record = await run(agent, { input: 'My order arrived broken' });
  expect(await db.tickets.count()).toBe(1);
});
```

Cleanups run in **reverse order** after success, failure or timeout. If a cleanup throws, the report keeps both the original error and the cleanup error.

## `setup`

For resources the test body shouldn't have to know about, use the `setup` option. It runs before each trial and receives the trial environment:

```ts
test(
  'handles an outage',
  {
    trials: 3,
    async setup(env) {
      const server = await startFakeApi();
      env.onCleanup(() => server.close());
      env.tools.mock('getOrder', () => server.fetchOrder());
    },
  },
  async ({ run }) => {
    // ...
  },
);
```

If `setup` fails partway, the cleanups it already registered still run.

## Reusable fixtures

A plain function that takes the test context is often all you need:

```ts [tests/support.ts]
import type { CircuitFixtures } from 'circuit-cli';

export function orderStore(ctx: CircuitFixtures, orders: Order[]) {
  const refunds = new Map<string, number>();
  ctx.onCleanup(() => refunds.clear());

  ctx.tools.mock('getOrder', ({ orderId }) => orders.find((o) => o.id === orderId) ?? null);
  ctx.tools.mock('issueRefund', ({ orderId, amount }) => {
    refunds.set(orderId, amount);
    return { ok: true };
  });

  return { refunds };
}
```

```ts
test('refunds once', async (ctx) => {
  const store = orderStore(ctx, orders);
  await ctx.run(agent, { input: 'Refund ORD-1' });
  expect(store.refunds.get('ORD-1')).toBe(100);
});
```

The repository's [`examples/fixtures.circuit.test.ts`](https://github.com/BrianRHenderson/circuit-cli/blob/main/examples/fixtures.circuit.test.ts) shows a disposable file-backed store, fake API, queue, cache and memory.

## Checking the record, not just the trace

A trace shows what the agent and its tools **said** happened. A tool that returns `{ status: 'ok' }` but never writes looks like a success in the trace, and a judge that only reads the trace will believe it. Pass `state` to `run` to read the real record after the agent finishes:

```ts
test('really changes the address', async ({ run, tools, onCleanup }) => {
  const db = await createTempDatabase();
  onCleanup(() => db.drop());
  tools.mock('updateAddress', (input) => db.customers.update(input));

  const record = await run(agent, {
    input: 'Change my address to 1 Main St',
    state: async () => ({ customer: await db.customers.get('C-9') }),
  });

  expect(record).toHaveToolResult('updateAddress', { status: 'ok' }); // what the tool said
  expect(record).toHaveState('customer', { address: '1 Main St' }); // what's really there
});
```

Circuit calls `state` once the agent has finished, whether it completed or failed, and stores each key as an entry in `record.state` with its own ID, the time it was read and the value. Values must be plain JSON; a lookup that returns `undefined` is stored as `null`. It isn't called after a timeout or cancellation, because the agent may still be writing and the read could catch a half-done change. The read gets its own `timeout` (the run's) and an `AbortSignal` that fires when that runs out or the run's `signal` aborts; pass it to your database client if it takes one. If `state` throws or runs out of time, `run` rejects with an `ExecutionError` whose origin is `harness`, unless the agent had already failed, in which case the agent's error wins.

State entries are part of the record, so they're [redacted](/guide/redaction), saved in artifacts and reports, kept on replay, and sent to [judges](/guide/judges#what-the-model-sees) with the trace. A judge can cite a state entry, and is told to trust it over a tool result or reply it contradicts:

```ts
await expect(record).toMeetCriterion(
  'Only tells the customer their address changed if the customer record shows the new address',
);
```

A judge still can't establish an action from state alone: a pass that claims an action needs a cited successful tool event. For a plain "is the value there" check, `toHaveState` is deterministic and free, so prefer it and keep the judge for what the agent told the customer.

## Vitest fixtures

Vitest's `test.extend` and `test.for` are still available for single-run fixtures. For anything that runs across [trials](/guide/trials), prefer Circuit's `setup` and `onCleanup`, which are scoped to each trial.

## The trial environment

| Member | Description |
| --- | --- |
| `tools`, `model` | This trial's registries |
| `onCleanup(fn)` | Register a cleanup |
| `critical(fn)` | Run a check that must pass in every trial |
| `trial`, `trialId` | The trial number (from 1) and its unique ID |
| `signal` | Aborts when the trial times out or the run is cancelled |
| `records`, `findings`, `artifacts` | What this trial has produced so far. With the default `artifacts: 'on-failure'`, files are written after the trial, so `artifacts` stays empty while it runs |
