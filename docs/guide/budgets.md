---
description: Cap model calls and cost per execution, per test or across a whole run, and handle timeouts.
---

# Budgets and timeouts

An agent loop that never ends can burn money fast. Budgets stop runaway agents **before** the next request is sent.

## Budgets

```ts
test(
  'stays cheap',
  { trials: 10, budget: { modelCalls: 6 }, testBudget: { cost: 0.5 } },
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
| `modelCalls` | Model requests, including blocked attempts |
| `cost` | Reported or estimated cost, in one currency |

You can also pass `budget` to an individual `run`. When limits come from several places, the **tightest** applies.

## How enforcement works

Budgets gate controlled model requests through `context.callModel`.

- Before each request, Circuit checks the call count. If the next call would exceed a limit, it's blocked and the run fails.
- A provider reports cost only **after** a request. So the first request that pushes spend over the cap fails, and every later request is blocked.
- With a `cost` limit, parallel requests overlap only when each one's `maxModelCallCost` is declared and they fit in what is left. Otherwise each request waits for the cost of the one before it. Waiting counts toward `timeout`, and with a `testBudget` it also applies between trials that run at once.
- A timeout or cancellation ends a request's turn, so the next one can start even if the provider ignores the signal. If that provider replies later, the cost it reports still counts. Spending can then pass the limit, and a later run can be the one that fails.
- A request that fails costs what the provider reported, or nothing, so an outage doesn't use up the budget. A request that succeeds without reporting a cost stops the run, because Circuit won't spend money it can't count.

A run that a budget stops fails its trial. The message names the limit and where it was set, such as `testBudget.modelCalls 8 reached (set in the project config).`, and the [`ExecutionError`](/reference/errors#executionerror) has the origin `'budget'`.

::: warning Model calls inside a provider function
Under a `cost` limit, don't call `callModel` from inside another request's provider function, and don't run another agent there on the same `testBudget`, unless the declared maximums fit together. The outer request holds its turn until it ends, so the inner one can wait for it until `timeout`, or forever in a `runAgent` without one.
:::

::: warning The adapter boundary
Circuit can only police calls that go through the context. A direct SDK call in your agent is invisible to budgets.
:::

## Run budgets

`budget` and `testBudget` are checked inside one test worker. To cap a whole run, across every test file and worker, set `runBudget` in `circuit.config.ts` and run through the Circuit CLI:

```ts [circuit.config.ts]
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  runBudget: { modelCalls: 100, cost: 2 },
});
```

Every test worker asks the CLI before each model call. Here the whole run makes at most 100 model calls, including retries and [judge](/guide/evaluation) calls, and stops when it has spent 2.

| Limit | Description |
| --- | --- |
| `modelCalls` | Model calls that agents and judges start in the run |
| `cost` | Total spend in the run, in one currency |

### What a call costs

- A call costs what the provider reports, or what an adapter estimates.
- A call that reports no cost counts as its `maxModelCallCost`, the highest cost that you declare for one call. The built-in judges never report a cost, so set it for them. Set `0` for a local model that costs nothing.
- When such a call has no `maxModelCallCost`, or it isn't zero or a positive number, spending is unknown. A run with a `cost` limit then refuses every later call.
- A transport failure with no reply adds no cost. An interrupted generation or an answer the adapter cannot parse still counts. If a built-in judge receives a malformed provider response, valid token counts are enough to apply the same `maxModelCallCost` rules. An HTTP success status alone is insufficient.
- A [scripted](/guide/scripting-models) model reply costs what its `usage` says, or nothing. It still counts as a model call.

```ts
const judge = anthropicEvaluator({ apiKey, model, maxModelCallCost: 0.02 });
```

### Going over the cost limit

Calls don't wait for each other. No new call starts once spending reaches `cost`, but calls that are already running finish, so the run can end a little over the limit. Lower [`fileConcurrency`](/reference/config) or `concurrency` to keep that small. The `modelCalls` limit is exact.

### Refused calls

An agent whose call is refused ends with an error, not a failure, because the agent did nothing wrong. A refused evaluation is **inconclusive**. A refused [appeal](/guide/appeals#cost-limits) is skipped instead, and the first verdict stands.

Custom evaluators must declare `budgetAware: true` and send each model request through the supplied `context.modelCall`, or they're refused. See [Custom evaluators](/guide/evaluation#budgets).

### Reports

The terminal report starts with what the run used:

```text
Run budget: 100 of 100 model calls, cost 0.18 of 2
  blocked 3 calls: runBudget.modelCalls 100 reached.
```

The JSON report has the same in `runBudget`: `modelCalls`, `cost` (`null` when it's unknown), `limit`, the number of `blocked` calls, and the `reason` for the first one.

### Restrictions

- `runBudget` must be set in the project config, not in `suiteTest` or test options.
- Tests must run through `circuit test`. Running Vitest directly with a run budget configured is an error.
- If a worker loses its connection to the CLI, its next model call is an error.

::: warning The adapter boundary
As with every budget, Circuit can only count calls that go through `context.callModel` or `context.modelCall`.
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

### Trial limit

`timeout` covers one execution. `trialTimeout` covers the whole trial: setup, every `run`, every conversation turn and every judge call. It defaults to 5 minutes, or `timeout` plus 500 ms if that is longer.

```ts
test('settles in three turns', { timeout: 20_000, trialTimeout: 60_000 }, async ({ conversation }) => {
  // each turn may take 20 seconds, and all of them together 60
});
```

When it expires, Circuit aborts the trial's `signal`, which stops its runs and judge calls, runs the cleanups and reports the trial as an **error**. Each retry gets the full limit again. You don't need to set Vitest's `testTimeout`: Circuit works it out from the number of trials.

Set the limit of a single judge call on the evaluator, with its [`timeout`](/guide/judges#providers) option.

## Hard termination

An agent that ignores the signal, or blocks the thread, can only be stopped from outside. Run it in a child process with an adapter of your own:

```ts
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defineAdapter } from 'circuit-cli';

const agent = defineAdapter<string, string>({
  name: 'child-process',
  capabilities: { tools: 'unavailable', models: 'unavailable', cancellation: true },
  async execute(input, { signal }) {
    const { stdout } = await promisify(execFile)(process.execPath, ['./dist/agent.js', input], {
      signal,
      killSignal: 'SIGKILL',
    });
    return stdout;
  },
});

test('terminates a hung agent', { timeout: 2_000 }, async ({ run }) => {
  await expect(run(agent, { input: 'loop forever' })).rejects.toThrow();
});
```

Here `agent.js` is a script that reads its input from `process.argv[2]` and writes its answer to stdout. A module that only exports a function would print nothing. Circuit aborts the signal on a timeout, and Node then kills the process.

`execFile` fails when the output is over 1 MB, unless you raise `maxBuffer`. Operating systems also limit the length of an argument, so send a large input on stdin or in a file.

The child can't report tool or model calls, so tool and model coverage are `unavailable`.

### Execution and credentials

Run trusted projects only. Circuit loads project configuration, test files and any replay check you select with your account's permissions. A child process inherits the environment by default, including keys loaded with `--env-file`. Keep secrets out of CI jobs that run untrusted contributions.

Live calls can send prompts and inputs to the configured endpoint. Judges can also send evidence. Inspect saved artifacts and reports before sharing them. Configure redaction for sensitive content. Redaction of saved evidence does not filter outgoing requests.

::: danger Not a sandbox
Cancellation can stop a worker. It cannot undo external changes or restrict network access. Use mocks for anything with side effects.
:::

## Isolation between test files

Vitest runs each test file in its own process by default. To change that, pass Vitest's `--pool` option, such as `circuit test --pool threads`, or set `pool` in your Vitest config.
