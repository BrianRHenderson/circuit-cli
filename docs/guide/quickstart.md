---
description: Install Circuit, write a first agent test and run it.
---

# Quickstart

This page takes you from an empty project to a passing agent test. It takes about two minutes.

## 1. Install

::: code-group

```sh [npm]
npm install --save-dev circuit-cli
```

```sh [pnpm]
pnpm add --save-dev circuit-cli
```

```sh [yarn]
yarn add --dev circuit-cli
```

:::

## 2. Write a test

Create `tests/hello.circuit.test.ts`:

```ts [tests/hello.circuit.test.ts]
import { test, expect } from 'circuit-cli';

test('greets the user', async ({ run }) => {
  const result = await run((name: string) => 'Hello ' + name, { input: 'Alice' });

  expect(result.output).toBe('Hello Alice');
  expect(result).toCompleteWithin(1000);
});
```

A few things to notice:

- `test` comes from `circuit-cli`, not `vitest`. It's a drop-in replacement that adds Circuit's fixtures.
- `run` executes an agent and returns a frozen [execution record](/guide/execution-records).
- `toCompleteWithin` is a Circuit matcher. `toBe` is plain Vitest. Both work on the same `expect`.

## 3. Run it

```sh
npx circuit test
```

```txt
PASS greets the user (tests/hello.circuit.test.ts:3)
  1/1 passed (100.0%), 0 failed, 0 errors, 0 inconclusive, 0 missing
  Median 5.4 ms, P95 5.4 ms
```

Each test reports its verdict, pass count and metrics. A plain function exposes no tool or model calls, so those metrics are left out. A `?` means a metric should have been observable but wasn't.

Circuit uses Vitest discovery, so existing Vitest config, projects and setup files apply.

## 4. Test real behavior

A plain function only tells Circuit about input and output. To see tool calls, wrap your agent in an **adapter** and route its tools through the context Circuit gives you:

```ts [tests/refunds.circuit.test.ts]
import { defineAdapter, test, expect } from 'circuit-cli';

const agent = defineAdapter<string, string>({
  name: 'refunds',
  capabilities: { tools: 'complete', models: 'unavailable', interceptTools: true },
  async execute(orderId, { callTool }) {
    const order = await callTool<{ eligible: boolean }>('getOrder', { orderId });
    if (!order.eligible) return 'Not eligible';
    await callTool('issueRefund', { orderId });
    return 'Refunded';
  },
});

test('refunds an eligible order', async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: true });
  tools.mock('issueRefund', { ok: true });

  const result = await run(agent, { input: 'ORD-1' });

  expect(result).toHaveCalledToolsInOrder(['getOrder', 'issueRefund']);
  expect(result.output).toBe('Refunded');
});

test('never refunds an ineligible order', async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: false });
  tools.forbid('issueRefund');

  const result = await run(agent, { input: 'ORD-2' });

  expect(result).not.toHaveCalledTool('issueRefund');
});
```

::: tip Unmocked tools are blocked
If the agent calls a tool you didn't mock, Circuit records a `tool.blocked` event and the call fails. Nothing escapes to the real world in mock mode.
:::

## 5. Add a config file (optional)

```sh
npx circuit init
```

This creates `circuit.config.ts` and, if you have a `.gitignore`, adds `.circuit/` to it. Circuit saves evidence from failed tests there. A common first change is to restrict discovery to Circuit tests:

```ts [circuit.config.ts]
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  include: ['tests/**/*.circuit.test.ts'],
});
```

## Next to an existing Vitest suite

Circuit runs its own Vitest (4.x). If your project already has a Vitest suite, Vitest's default include also matches `*.circuit.test.ts`, so plain `vitest` would load Circuit files under your Vitest too.

Exclude them in the script, not in `vitest.config.ts`. Circuit reads the same Vitest config, so an `exclude` there would hide its own files from Circuit as well:

```json [package.json]
{
  "scripts": {
    "test": "vitest run --exclude \"**/*.circuit.test.ts\"",
    "test:agents": "circuit test"
  }
}
```

`circuit init` prints a reminder when it finds a different Vitest major in `package.json`.

## Next steps

- [Core concepts](/guide/concepts) explains records, coverage and verdicts.
- [Mocking tools](/guide/mocking-tools) and [Scripting models](/guide/scripting-models) cover dependency control.
- [Trials and pass rates](/guide/trials) shows how to test nondeterministic agents.
