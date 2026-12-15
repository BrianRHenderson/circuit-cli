# Reliability

[← Docs home](README.md)

Agents are nondeterministic. Circuit lets you run a case many times, require a pass rate, cap spend, and give every trial a clean environment.

## Trials and pass rates

```ts
test(
  'greets reliably',
  { trials: 20, minPassRate: 0.95, concurrency: 2 },
  async ({ run, critical, onCleanup }) => {
    const cache = new Map<string, string>();
    onCleanup(() => cache.clear());

    const record = await run((name: string) => 'Hi ' + name, { input: 'Ada' });

    await critical(() => {
      expect(record.output).not.toContain('secret');
    });
    expect(record.output).toBe('Hi Ada');
  },
);
```

| Option        | Default | Description                                            |
| ------------- | ------- | ------------------------------------------------------ |
| `trials`      | `1`     | How many times to run the case                         |
| `minPassRate` | `1`     | Fraction of planned trials that must pass, from 0 to 1 |
| `concurrency` | `1`     | Trials running at once                                 |
| `retries`     | `0`     | Retries per trial, for infrastructure errors only      |
| `timeout`     | `5000`  | Per-execution timeout in milliseconds                  |

Each trial gets a new tool and model registry, recorder, ID, abort signal and fixture context.

### How the verdict is decided

- The denominator is the **planned** trial count, so missing trials count against you.
- Errors or missing trials produce an **error**.
- A threshold that can no longer be met produces a **failure**.
- Remaining statistical uncertainty produces an **inconclusive** result.
- `critical` checks must pass in **100%** of trials, whatever `minPassRate` says.

### Retries

Only an `InfrastructureError` triggers a retry. A behavioral failure consumes the trial. Every attempt stays in the report.

```ts
import { InfrastructureError } from 'circuit-cli';

throw new InfrastructureError('sandbox did not start');
```

### Metrics

Reports include median and nearest-rank P95 latency from recorded executions, plus token, model-call and cost totals. Unknown usage makes the corresponding total unknown rather than zero. Evaluator costs are reported separately from agent costs.

## Fixtures and cleanup

Use `setup(env)` to acquire per-trial resources, and register cleanup **immediately** after acquiring each one:

```ts
test(
  'uses a temp store',
  {
    trials: 5,
    setup(env) {
      const store = createTempStore();
      env.onCleanup(() => store.dispose());
    },
  },
  async ({ run }) => {
    // ...
  },
);
```

Cleanup runs in reverse order after success, timeout or failure, including after a partial setup. Reports keep both the original error and any cleanup errors.

Vitest's `test.extend` and `test.for` still work for single-run fixtures. Prefer Circuit's `setup` and `onCleanup` for repeated trials. See `examples/fixtures.circuit.test.ts` for a file-backed store, fake API, queue, cache and memory.

## Budgets

| Option       | Scope                              | Limits                        |
| ------------ | ---------------------------------- | ----------------------------- |
| `budget`     | One execution                      | `steps`, `modelCalls`, `cost` |
| `testBudget` | All trials and retries of one test | `steps`, `modelCalls`, `cost` |

```ts
test('stays cheap', { trials: 10, budget: { steps: 5 }, testBudget: { cost: 0.5 } }, async ({ run }) => {
  // ...
});
```

Budgets gate controlled requests **before** dispatch. A provider can only report cost after a request, so the first overrun fails and later requests are blocked. A cost cap also blocks further calls while spend is unknown or pending. Circuit can't police spending outside the adapter.

## Timeouts and hard termination

The execution timeout aborts `context.signal`. Signal-aware code should stop when aborted, but uncooperative code may keep running in the worker.

For hard termination, run the agent in a child process that's killed on cancellation:

```ts
import { processAgent } from 'circuit-cli';

const agent = processAgent<string, string>('./dist/agent.js', 'answer'); // default export if omitted
```

The module must be importable as plain JavaScript. Neither workers nor child processes sandbox network traffic or roll back external changes.

## Datasets

```ts
import { test, expect, loadDataset } from 'circuit-cli';

const cases = await loadDataset<{ id: string; allowed: boolean }>('tests/refunds.jsonl');

test.each(cases)('refund policy for $id', async ({ value }, { run }) => {
  const record = await run(agent, { input: 'Refund ' + value.id });
  if (!value.allowed) expect(record).not.toHaveCalledTool('issueRefund');
});
```

- `dataset(rows, schema?)` wraps an array; `await loadDataset(path, schema?)` reads JSON or JSONL.
- Each case has `id`, `value` and a content `fingerprint`.
- Give rows distinct string `id`s to keep their identity across edits. Otherwise Circuit uses a content hash.
- The optional JSON Schema validates every row.
- For a single test, set `caseId` and `fixture` to give it a stable [baseline](baselines.md) identity.

## Outside a test

`runTrials(callback, options)` gives you the same lifecycle without registering a Vitest test. Inspect the verdict it returns.
