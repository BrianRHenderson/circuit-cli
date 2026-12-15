---
description: Cap steps, model calls and cost per run or per test, and handle timeouts.
---

# Budgets and timeouts

An agent loop that never ends can burn money fast. Budgets stop runaway agents **before** the next request is sent.

## Budgets

```ts
test(
  'stays cheap',
  { trials: 10, budget: { steps: 6 }, testBudget: { cost: 0.5 } },
  async ({ run }) => {
    const record = await run(agent, { input: 'Plan my trip' });
    expect(record.status).toBe('completed');
  },
);
```

| Option | Scope |
| --- | --- |
| `budget` | One execution |
| `testBudget` | Every trial and retry of one test, combined |

Each accepts:

| Limit | Counts |
| --- | --- |
| `steps` | Model requests, including blocked attempts |
| `modelCalls` | Model requests |
| `cost` | Reported or estimated cost, in one currency |

You can also pass `budget` to an individual `run`. When limits come from several places, the **tightest** applies.

## How enforcement works

Budgets gate controlled model requests through `context.callModel`.

- Before each request, Circuit checks the step and call counts. If the next call would exceed a limit, it's blocked and the run fails.
- A provider reports cost only **after** a request. So the first request that pushes spend over the cap fails, and every later request is blocked.
- With a `cost` limit, a request is also blocked while the previous request's cost is still pending or unknown. Circuit won't spend money it can't count.

::: warning The adapter boundary
Circuit can only police calls that go through the context. A direct SDK call in your agent is invisible to budgets.
:::

## Timeouts

`timeout` is the per-execution limit in milliseconds (default `5000`). When it expires, Circuit aborts `context.signal` and records the run as `timed_out`.

```ts
test('gives up on a slow search', { timeout: 1_000 }, async ({ run, tools }) => {
  tools.mock('search', { hits: [] }).delay(5_000);
  await expect(run(agent, { input: 'find shoes' })).rejects.toThrow();
});
```

Signal-aware code stops promptly. Code that ignores the signal may keep running in the background worker.

## Hard termination

For agents you can't make cooperative, `processAgent` runs a module in a child process and kills the process on cancellation or timeout:

```ts
import { processAgent } from 'circuit-cli';

const agent = processAgent<string, string>('./dist/agent.js', 'answer');

test('terminates a hung agent', { timeout: 2_000 }, async ({ run }) => {
  await expect(run(agent, { input: 'loop forever' })).rejects.toThrow();
});
```

- The module must be importable as plain JavaScript. Build TypeScript first.
- The second argument names the export to call. It defaults to `default`.
- The child can't report tool or model calls, so tool and model coverage are `unavailable`.

::: danger Not a sandbox
Neither workers nor child processes isolate network access or roll back external changes. Use mocks for anything with side effects.
:::

## Process isolation for test files

Separately, `isolation: 'process'` in config runs **test files** in isolated Vitest forks. Use it when tests share global state. For a single hanging operation, use `processAgent`.
