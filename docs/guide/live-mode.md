---
description: Run agents against real tools and models, safely and deliberately.
---

# Live mode

Mock mode is the default and should cover most of your suite. Live mode runs real tool handlers and a real model, for smoke tests and for measuring real-world pass rates.

## Requirements

A run is live only when **all** of these hold:

1. The adapter declares `capabilities.live: true`. The [AI SDK adapter](/guide/ai-sdk) does when given a `model`.
2. The run's mode is `'live'`, set on the run, the test, the suite, the config, or with `--mode live`.
3. Live mode isn't disabled by `allowLive: false` at any layer.
4. Every tool the agent calls has a handler from `tools.intercept`, and the model has a provider from `model.connect` or the adapter.

Missing handlers are blocked before dispatch, just like unmocked tools in mock mode. `tools.forbid` still applies.

## Example

```ts
test('live smoke test', { mode: 'live', trials: 5, minPassRate: 0.8, testBudget: { cost: 0.25 } }, async ({ run, tools, model }) => {
  tools.intercept('getOrder', ({ orderId }, signal) => ordersApi.get(orderId, { signal }));
  tools.forbid('issueRefund');
  model.connect(myProvider);

  const record = await run(agent, { input: 'Where is ORD-1?' });
  expect(record).toHaveCompletedTool('getOrder');
});
```

## Model providers

A provider is a function from the model input and an abort signal to a reply:

```ts
model.connect(async (input, signal) => {
  const response = await callMyLLM(input, { signal });
  return {
    result: { type: 'text', text: response.text },
    usage: { tokens: response.usage.total, cost: response.cost, source: 'provider' },
  };
});
```

For estimated costs, use `source: 'estimate'` and set `pricing` to a description of the price you used. Keep every amount in a run in the same currency.

## Locking live mode off

In CI or shared environments, forbid live calls entirely:

```ts [circuit.config.ts]
export default defineConfig({ allowLive: false });
```

`allowLive: false` can't be overridden by a test, a suite or a CLI flag. A run that asks for live mode throws `Live dependencies are disabled by configuration.`

## Recommendations

- Put live tests in their own files or Vitest [project](https://vitest.dev/guide/projects) and run them on a schedule, not on every push.
- Always set a `testBudget.cost`.
- Keep `tools.forbid` on anything destructive, even in live mode.
- Read keys from environment variables and add them to [`redaction.secrets`](/guide/redaction).
