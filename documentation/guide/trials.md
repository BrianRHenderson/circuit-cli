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
  19/20 passed (95.0%), 1 failed, 0 errors, 0 inconclusive, 0 missing
  Median 842.0 ms, P95 1910.3 ms, model calls 40, tools 20, steps 40, tokens 51200, cost 0.031, …
```

## Options

| Option | Default | Description |
| --- | --- | --- |
| `trials` | `1` | How many times to run the test body |
| `minPassRate` | `1` | Fraction of **planned** trials that must pass, from 0 to 1 |
| `concurrency` | `1` | How many trials run at once |
| `retries` | `0` | Extra attempts per trial, for infrastructure errors only |
| `timeout` | `5000` | Per-execution timeout in milliseconds |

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

1. **Error** if any trial errored or is missing.
2. **Fail** if any [critical check](#critical-checks) was violated, or if trials failed and even counting every inconclusive trial as a pass, the pass rate would be below `minPassRate`.
3. **Inconclusive** if any trial was inconclusive.
4. **Pass** otherwise.

The denominator is always the planned count. With `trials: 20, minPassRate: 0.95`, you need 19 passes out of 20.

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

## Retries

Only an `InfrastructureError` triggers a retry. A normal assertion failure consumes the trial, because retrying behavioral failures would hide exactly the flakiness you're trying to measure.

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

## Metrics

The report for each test includes:

- pass count and pass rate
- median and nearest-rank P95 latency, from recorded executions
- total tool calls, model calls, tokens and cost
- critical violations

Unknown usage makes a total unknown rather than zero. Evaluator costs are reported separately from agent costs.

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

console.log(report.verdict, report.passed, report.planned);
```
