---
description: Cap steps, model calls and cost per execution, per test or across a whole run, and handle timeouts.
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
  runBudget: {
    modelCalls: 100,
    cost: 2,
    agent: { modelCalls: 80 },
    evaluator: { modelCalls: 20 },
  },
});
```

The CLI starts a coordinator that every worker asks before each controlled model call. Here it allows at most 100 model dispatches in total, including retries and [evaluator](/guide/evaluation) calls, and at most 2 units of spend.

| Option | Description |
| --- | --- |
| `modelCalls` | Total controlled model dispatches in the run |
| `cost` | Total spend in the run, in one currency |
| `agent` | `{ modelCalls?, cost? }` ceiling for agent calls |
| `evaluator` | `{ modelCalls?, cost? }` ceiling for evaluator calls |
| `enforcement` | `'hard'` (default) or `'soft'`. Applies to cost limits. |
| `maxAppeals` | The most [appeals](/guide/appeals#cost-limits) in the run. Once reached, first verdicts stand. |

The `agent` and `evaluator` limits are **ceilings, not reserved shares**: in the example, agent calls can use up to 80, but if they use 80, only 20 remain for evaluators.

### Hard enforcement

By default, Circuit never risks going over a cost cap. Before each call it reserves the call's **guaranteed maximum** cost, and blocks the call if the reservation would exceed the cap. When the provider reports the real cost, the reservation is settled.

That means every call needs a declared maximum, even when it's zero:

```ts
const agent = defineAdapter<string, string>({
  name: 'support',
  capabilities: { tools: 'complete', models: 'complete', usage: 'complete' },
  maxModelCallCost: 0.01, // guaranteed upper bound for each call
  async execute(input, context) {
    // ...
  },
});
```

`aiAgent`, `anthropicEvaluator`, `openAIEvaluator` and `createEvaluator` accept `maxModelCallCost` too. A call without a guarantee is blocked before dispatch.

A reported cost is treated as confirmed unless it's marked `source: 'estimate'`. For estimated or unknown costs, hard mode keeps the full reservation, so they can't push spend past the cap.

### Soft enforcement

`enforcement: 'soft'` accepts calls without a guaranteed maximum and costs that are unknown. New calls stop once **accounted** spending reaches the cap, so a single call can overrun it. The report records missing costs and overruns.

`modelCalls` limits stay strict in both modes.

### Evaluators

A blocked evaluation is **inconclusive**. A blocked [appeal](/guide/appeals#cost-limits) is skipped instead, and the first verdict stands. Custom evaluators must declare `budgetAware: true` and send each model request through the supplied `context.modelCall`, or they're blocked. See [Custom evaluators](/guide/evaluation#budgets).

### Reports

The terminal report starts with a summary of each scope that has a limit or was used:

```text
Run budget (hard)
  overall: 12 of 40 model calls, cost 0.18 of 0.5
  agent: 12 model calls, cost 0.18
```

When there are any, it adds reserved cost, calls without a confirmed cost, how far a scope went over its cost limit (`over by`), appeals, how many calls were blocked and why, and why the budget halted (`halted:`). The JSON report's `runBudget` has the exact figures, in billionths, and every blocked operation. Its `appeals` field shows appeals admitted and refused under `maxAppeals`.

### Restrictions

- `runBudget` must be set in the project config, not in `suiteTest` or test options.
- Tests must run through `circuit test`. Running Vitest directly with a run budget configured, `maxAppeals` included, is an error.
- `maxAppeals` on its own only counts appeals, so evaluators don't need `budgetAware` for it.
- If a worker loses its connection to the coordinator, later calls from that worker are blocked once the loss is detected. A call reserved just before the loss may still start.

::: warning The adapter boundary
As with every budget, the coordinator can only count calls that go through `context.callModel` or `context.modelCall`.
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
