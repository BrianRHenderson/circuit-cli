---
description: Check that a custom adapter really behaves the way its capabilities say.
---

# Adapter conformance

Circuit trusts an adapter's [capability declarations](/guide/running-agents#adapters). If an adapter says it supports cancellation but ignores the abort signal, or says it intercepts tools but lets a forbidden tool run, tests that rely on those claims can pass when they shouldn't.

`checkAdapterConformance` runs short offline probes that exercise those claims against your adapter. It doesn't need Vitest, so you can call it from any test runner or a plain script.

```ts
import { defineAdapter } from 'circuit-cli/core';
import { checkAdapterConformance } from 'circuit-cli/testing';

const createAdapter = () =>
  defineAdapter<string, string>({
    name: 'local-model',
    capabilities: { tools: 'unavailable', models: 'complete', usage: 'complete' },
    async execute(input, context) {
      const response = await context.callModel(input);
      return response.type === 'text' ? response.text : 'unexpected tool call';
    },
  });

const results = await checkAdapterConformance({
  createAdapter,
  modelUsage: () => ({ adapter: createAdapter(), input: 'hello' }),
});
// modelUsage: pass
// cancellation, blockedTool, parallelTools, memory, messages,
// conversation, streaming, interceptModels, live: unsupported

if (results.some((result) => result.status === 'fail')) {
  throw new Error('Adapter conformance failed');
}
```

Each result is `{ scenario, status, diagnostic }`, where `status` is one of:

| Status | Meaning |
| --- | --- |
| `pass` | The probe saw the declared behaviour |
| `fail` | The probe saw something else, or a declared capability in the table below has no fixture |
| `unverified` | Declared, but an offline probe can't check it. Verify it separately. |
| `unsupported` | Not declared |

## Probes

Each probe runs when the adapter declares the matching capability. Provide a fixture for each of these capabilities you declare: without one, the probe **fails**. Other declared capabilities, such as `live`, take no fixture and are `unverified`. An undeclared capability is reported as `unsupported`.

| Fixture | Runs when the adapter declares | Checks |
| --- | --- | --- |
| `cancellation` | `cancellation: true` | Aborting mid-flight records a `cancelled` execution and runs the adapter's cleanup |
| `blockedTool` | `interceptTools: true` | A forbidden tool is blocked before its real side effect happens |
| `parallelTools` | `tools` coverage other than `'unavailable'` | Two concurrent tool calls get distinct operation IDs, and each response is matched to its own request when they arrive in reverse order |
| `modelUsage` | `models` or `usage` coverage other than `'unavailable'` | A scripted model call completes, is recorded once, and, with usage coverage, its tokens and cost are recorded exactly |

Every fixture is a function that returns a fresh scenario: `{ adapter, input, cleanup? }`, plus the fields below. Create a new adapter for each scenario, wired to its real integration path. Its capabilities must match the ones `createAdapter` declares, or the probe fails.

### `cancellation`

```ts
cancellation: () => {
  const { adapter, started, cleaned } = createInstrumentedAdapter();
  return { adapter, input: 'long task', started, cleaned };
},
```

`started` resolves once the adapter's real in-flight operation has begun. `cleaned` resolves when its abort cleanup has finished.

### `blockedTool`

```ts
blockedTool: () => {
  let refunds = 0;
  return {
    adapter: createAdapter({ onRefund: () => refunds++ }),
    input: 'refund ORD-1',
    toolName: 'issueRefund',
    sideEffects: () => refunds,
  };
},
```

`sideEffects` counts the tool's real effect. The probe forbids `toolName` and checks the count stays at zero.

### `parallelTools`

```ts
parallelTools: () => ({
  adapter: createAdapter(),
  input: 'look up both orders',
  toolName: 'getOrder',
  first: { orderId: 'ORD-1' },
  second: { orderId: 'ORD-2' },
}),
```

`first` and `second` are the two distinct inputs the adapter should send. The probe mocks the tool and releases the responses in reverse order.

### `modelUsage`

```ts
modelUsage: () => ({
  adapter: createAdapter(),
  input: 'Is the claim valid?',
  reply: '{"verdict":"valid"}',
}),
```

`reply` is the text the scripted model answers with. Set it when the adapter parses the model's answer, such as JSON. The default is a plain sentence. The adapter must call the model exactly once.

## Options

| Option | Description |
| --- | --- |
| `createAdapter` | **Required.** Returns a fresh adapter, used to read its declarations |
| `timeout` | Limit for each asynchronous phase of a probe, in ms. Default `1000`. |

Each scenario's `cleanup` callback must release any work it started. It runs even when a probe fails.

## What a pass means

- Probes use mock mode and controlled tool and model responses. The helper never enables live mode.
- A pass applies to the exercised fixture only, not every path through the adapter.
- Partial declarations don't become complete coverage. With any `'partial'` coverage, the results include an `unverified` `partialCoverage` entry saying so.
- Memory, messages, conversation, streaming, model interception and live behavior can't be verified by this helper. When an adapter declares one of these, the result is `unverified`.
- Diagnostics never include fixture values or exception text, so results are safe to log.

::: warning Keep fixtures offline
Code that bypasses the context can still reach external resources, so fixtures must be local. Synchronous code that blocks the event loop can't be interrupted by the timeout.
:::
