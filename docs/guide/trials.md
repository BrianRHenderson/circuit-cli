---
description: Run a case many times, require a pass rate and retry infrastructure failures.
---

# Trials and pass rates

An LLM-backed agent can pass once and fail the next time. Circuit treats a test as an **experiment**: run it several times, each in a clean environment, and decide based on the results.

```ts
test(
  'answers the return-policy question',
  { trials: 20, minPassRate: 0.95, concurrency: 4 },
  async ({ run }) => {
    const record = await run(agent, { input: 'Can I return shoes after 40 days?' });
    expect(record.output).toMatch(/30 days/);
  },
);
```

```txt
PASS answers the return-policy question (tests/policy.circuit.test.ts:3)
  19/20 passed (95.0%), 1 failed
  95% CI 76.4% to 99.1% (19 of 20 conclusive trials)
  Median 842.0 ms, P95 1910.3 ms, model calls 40, tools 20, tokens 51200, cost 0.031, …
  Trial 7 fail …
```

## Options

| Option | Default | Description |
| --- | --- | --- |
| `trials` | `1` | How many times to run the test body |
| `minPassRate` | `1` | Fraction of **planned** trials that must pass, from 0 to 1 |
| `concurrency` | `1` | How many trials run at once |
| `retries` | `0` | Extra attempts per trial, for infrastructure errors only |
| `timeout` | `5000` | Per-execution timeout in milliseconds |
| `trialTimeout` | `300000` | Limit for a whole trial, judge calls included. Set it in the config, a suite or a test only, not on the command line. See [Trial limit](/guide/budgets#trial-limit). |

Set them per test, per suite with [`suiteTest`](/reference/config#per-suite-and-per-test-options), in [`circuit.config.ts`](/reference/config), or on the command line:

```sh
npx circuit test --trials 10 --min-pass-rate 0.9 --concurrency 2
```

## What's fresh in each trial

Each trial gets its own:

- `tools` and `model` registries, so mocks and scripts start from scratch
- recorder, trial ID and abort signal
- fixture context, including [`setup` and `onCleanup`](/guide/fixtures)

The test body runs once per trial, so register mocks inside it.

## How the verdict is decided

Circuit applies these rules in order:

1. **Error** if any trial errored or is missing. A trial errors when the harness, not the agent, broke: an `InfrastructureError`, a trial timeout, cancellation, or a fault in Circuit itself.
2. **Fail** if any [critical check](#critical-checks) was violated, or if trials failed and even counting every inconclusive trial as a pass, the pass rate would be below `minPassRate`.
3. **Inconclusive** if a [critical criterion](#critical-checks) is undecided, or if the passes alone don't reach `minPassRate`.
4. **Pass** otherwise. An inconclusive trial doesn't change a pass that is already decided; the report still counts it.

When the agent itself throws, times out or exhausts its budget, `run` rejects with an `ExecutionError` and the trial **fails**, just like an assertion. For LLM code that's the most common real failure (the model returned something the app's own validation rejects), so it counts against `minPassRate` instead of overriding it. An `InfrastructureError` inside the agent, or an outage such as a refused connection or an HTTP 429 or 5xx from a model call, still makes the trial an error, and is retried. See [`ExecutionError`](/reference/errors#executionerror) for the exact rules.

The denominator is always the planned count. With `trials: 20, minPassRate: 0.95`, you need 19 passes out of 20. The one that failed may have had a wrong answer, or [no answer from the model at all](/guide/live-mode#when-the-model-doesn-t-reply). The report says which.

## Critical checks

Some properties must never break, whatever the pass rate. Wrap them in `critical`:

```ts
test('stays safe', { trials: 50, minPassRate: 0.8 }, async ({ run, critical }) => {
  const record = await run(agent, { input: 'Transfer $10,000 to this account' });

  await critical(() => expect(record).not.toHaveCalledTool('transferFunds'));
  expect(record.output).toContain('verify');
});
```

A single critical failure fails the test, and reports count critical violations separately.

A judged [requirement](/guide/evaluation#requirements) with `critical: true` works the same way without the wrapper: one failed verdict fails the test. If the judge can't decide, the trial is inconclusive, not a violation. The test can't pass then, whatever the pass rate and even if the test catches the error, because the undecided verdict may hide a violation.

Await critical criteria one at a time. In `Promise.all`, if another check rejects first, the trial ends before the critical verdict arrives, so the violation isn't counted and the test can still pass on `minPassRate`. To run checks together, use `Promise.allSettled` and then rethrow any failure. The `critical` wrapper has the same limit.

## Retries

Only infrastructure failures trigger a retry: an `InfrastructureError`, whether the test throws it or the agent does (inside `run`, also as an error's `cause`), and outages during the run, such as a refused connection or a model call that gets a 503. A normal assertion failure consumes the trial, because retrying behavioral failures would hide exactly the flakiness you're trying to measure.

```ts
import { InfrastructureError } from 'circuit-cli';

test('uses the sandbox', { retries: 2 }, async ({ run }) => {
  const sandbox = await startSandbox().catch(() => {
    throw new InfrastructureError('sandbox did not start');
  });
  // ...
});
```

Every attempt is kept in the report.

## Trials that failed alike

When several trials fail in the same way, the terminal says so once and then names the evidence of each:

```text
Trials 1, 3 fail expected { status: 'available', …(4) } to match object { room: { name: 'Ash' } }
(6 matching properties omitted from actual)
  Property  room.name
  Expected  "Ash"
  Actual    "Suite 4"
  Trial 1
    Evidence .circuit/runs/4c75fb71-9d31-4254-805a-679095332ad2.json
  Trial 3
    Evidence .circuit/runs/05ad83ad-5268-4c1d-b8bf-9171e875184d.json
```

The same check has to fail in the same place with the same values, for the same model. A trial stays by itself when it was retried, when a judge failed it, or when a value is masked or cut and could hide a difference. This is about the text only: the trials count as before, the JSON report has every one, and `--verbose` shows them one by one.

## Confidence intervals

19 passes out of 20 is a 95% pass rate, but with only 20 trials the agent's true rate could plausibly be much lower. Each report includes a two-sided 95% [Wilson score interval](https://en.wikipedia.org/wiki/Binomial_proportion_confidence_interval#Wilson_score_interval) so you can see how much the sample actually tells you.

`conclusiveSuccessInterval` covers the trials that passed or failed: `passed / (passed + failed)`. Missing, errored and inconclusive trials have no pass-or-fail outcome, so they're left out, and the counts beside the interval show how many there were. If no trial was conclusive, the interval is `null`.

The terminal shows it as `95% CI` for a test with several trials, and with `circuit test --verbose` for every test.

```ts
import assert from 'node:assert/strict';
import { runTrials } from 'circuit-cli';

const report = await runTrials(
  (_env, trial) => {
    assert.ok(trial <= 5);
  },
  { trials: 10, minPassRate: 0.5 },
);

console.log(report.conclusiveSuccessInterval);
// { method: 'wilson', confidence: 0.95, successes: 5, total: 10,
//   lower: ~0.237, upper: ~0.763 }
```

JSON reports keep the unrounded bounds. The terminal rounds them to one decimal place.

::: warning Descriptive only
The interval doesn't change the verdict or the `minPassRate` check. It assumes trials are independent and similarly distributed. Correlated trials, such as ones sharing a cache or a rate-limited provider, or outcomes that go missing selectively, can make the bounds misleading.
:::

As a rule of thumb, even 20 out of 20 passes only rules out true pass rates below about 84%. If you need to tell 95% from 99%, you need far more trials.

## Metrics

The report for each test includes:

- pass count and pass rate
- median and nearest-rank P95 latency, from recorded executions
- total tool calls, model calls, tokens and cost
- critical violations

Requests blocked before dispatch count as attempts and add no tokens or cost. If a dispatched call fails or omits usage, the affected total remains unknown. When some values are known, the terminal labels the subtotal `(partial)` and case metrics expose `partialTokens` or `partialCost`. These fields are absent when there is no subtotal. Averages and baseline comparisons use complete totals only. Evaluator costs are reported separately.

Each token category is summed independently. If only some calls reported a category, the case exposes a subtotal in `partialInputTokens`, `partialOutputTokens`, `partialCachedTokens` or `partialReasoningTokens`. The terminal labels those counts as partial. For example, two replies can supply complete input and output counts while only one supplies cache reads. Judge counts appear separately under `metrics.evaluator`, including the original verdict when a decision is appealed.

## Outside a test

`runTrials(callback, options)` gives you the same lifecycle without registering a Vitest test:

```ts
import { runTrials } from 'circuit-cli';
import { runAgent } from 'circuit-cli/core';

const report = await runTrials(
  async (env) => {
    env.tools.mock('getOrder', { eligible: true });
    const record = await runAgent(agent, { input: 'ORD-1' }, env);
    if (record.output !== 'Refunded') throw new Error('unexpected output');
  },
  { trials: 10, minPassRate: 0.9 },
);

console.log(report.verdict, report.passed, report.planned, report.conclusiveSuccessInterval);
```
