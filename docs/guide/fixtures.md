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

Circuit calls `state` once the agent has completed or failed, and stores each key as an entry in `record.state` with its own ID, the time it was read and the value. `state` may be `async`.

- **Not after a timeout or cancellation.** The agent may still be writing then, and the read could catch a half-done change, so the record has no `state`.
- **Return a plain object.** A `Map`, a class instance or a `Date` at the top level is an error, not an empty state.
- **Values must be JSON.** Only a top-level `undefined` (a lookup that found nothing) is stored as `null`. Nested values can't contain `undefined`, a `Date`, a `Map` or a class instance, so map ORM rows to plain objects first.
- **The read has its own deadline.** It gets the run's `timeout`, started afresh, and an `AbortSignal` that fires when that runs out or the run's `signal` aborts. Pass it to your database client if it takes one.
- **Failures are harness errors.** If `state` throws, rejects or runs out of time, `run` rejects with an `ExecutionError` whose origin is `harness`. If the agent had already failed, the agent's error wins and the read's failure is added to its message.

In a [conversation](/guide/conversations), pass `state` to `conversation(agent, { state })` to read it after every turn.

State entries are part of the record, so they're [redacted](/guide/redaction), saved in artifacts, kept on replay, and sent to [judges](/guide/judges#what-the-model-sees) with the trace. A judge can cite a state entry, and is told to trust it over a tool result or reply it contradicts:

```ts
await expect(record).toMeetCriterion(
  'Only tells the customer their address changed if the customer record shows the new address',
);
```

The terminal report prints each state entry under a failed attempt's trace (`state customer {...}`, shortened unless you pass `--verbose`), and the JSON report keeps it on each record. [Trace diffs](/guide/replay#comparing-two-traces) compare state like output, and [baselines](/guide/ci#changes-between-runs) warn when the state the agent left changed.

Volatile fields, such as timestamps and generated IDs, would make every run look different. Leave them out of diffs and baselines with `state.ignore` in `circuit.config.ts`:

```ts
export default defineConfig({
  state: { ignore: ['customer.updatedAt', 'orders.*.id', 'session'] },
});
```

Each path starts with the state entry's name. `*` matches any one key or array index, and a bare name such as `session` leaves out the whole entry. Ignored paths still appear in the record, reports and judge prompts; they're only left out of comparisons.

A judge still can't establish an action from state alone: a pass needs a cited successful tool event for each tool named in the requirement's `actions`. For a plain "is the value there" check, `toHaveState` is deterministic and free, so prefer it and keep the judge for what the agent told the customer.

## Vitest fixtures

Vitest's `test.extend` isn't available on Circuit's `test`, because Vitest sets those fixtures up once, outside the [trials](/guide/trials). Use `setup` and `onCleanup`, which run for each trial, or a helper function that takes the context. For a plain test without trials, import `test` from `vitest`.

## The trial environment

| Member | Description |
| --- | --- |
| `tools`, `model` | This trial's registries |
| `onCleanup(fn)` | Register a cleanup |
| `critical(fn)` | Run a check that must pass in every trial |
| `trial`, `trialId` | The trial number (from 1) and its unique ID |
| `signal` | Aborts when the trial times out or the run is cancelled |
| `records`, `findings`, `artifacts` | What this trial has produced so far. With the default `artifacts: 'on-failure'`, files are written after the trial, so `artifacts` stays empty while it runs |
