---
description: Install Circuit, write a first agent test and run it.
---

# Quickstart

This page takes you from an empty project to a passing agent test. It takes about two minutes.

Before running someone else's project or loading API keys, review [execution and credentials](/guide/budgets#execution-and-credentials).

## 1. Install

To try the release candidate for 1.0, use `circuit-cli@1.0.0-rc.5` in the command below.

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
PASS greets the user (tests/hello.circuit.test.ts:3) 4.5 ms

1 test: 1 passed (0.31 s)
```

A one-trial pass is a single line. A failure prints its cause once, the trace of events that led to it, and the path of a saved evidence file. A test with several [trials](/guide/trials) also reports its pass count, a confidence interval and metrics, and shows [trials that failed alike](/guide/trials#trials-that-failed-alike) once. `circuit test --verbose` prints every count and interval for every test.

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

To put an agent you already have under test, see [Test your existing agent](/guide/wrapping-agents).

## 5. Add a config file (optional)

```sh
npx circuit init
```

This creates `circuit.config.ts` and, if you have a `.gitignore`, adds `.circuit/` to it. Circuit saves evidence from failed tests there. The starter config runs only files named `*.circuit.test.ts` (or `.js`, `.mts` and so on):

```ts [circuit.config.ts]
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  include: ['**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}'],
  artifacts: 'on-failure',
  // fileConcurrency: 1, // one local model: run test files one at a time
});
```

Name your Circuit test files to match, or change `include`.

## Next to an existing Vitest suite

Circuit runs its own Vitest (5.x), also when your project has another version. If your project already has a Vitest suite, Vitest's default include also matches `*.circuit.test.ts`, so plain `vitest` would load Circuit files under your Vitest too.

Exclude them in the script, not in `vitest.config.ts`. Circuit reads the same Vitest config, so an `exclude` there would hide its own files from Circuit as well:

```json [package.json]
{
  "scripts": {
    "test": "vitest run --exclude \"**/*.circuit.test.*\"",
    "test:agents": "circuit test"
  }
}
```

`circuit init` prints this flag for you to paste. Put it before any `--` in the script.

### In a workspace

Install `circuit-cli` at the workspace root as well, or `circuit` can't run from there. With pnpm, that's `pnpm add -D -w circuit-cli`.

Create the [config file](#_5-add-a-config-file-optional) at the workspace root. Circuit then finds `*.circuit.test.*` files in every package. For each package's own `vitest.config` (aliases, setup files, environment) to apply to its Circuit tests, list the packages in the root config's [`projects`](https://vitest.dev/guide/projects):

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { projects: ['packages/*'] } });
```

Circuit then runs each package's Circuit tests in that package's project, using Circuit's `include` in place of the project's own. Without a root `projects` list, only the root config applies.

Vitest doesn't pass `--exclude` on to projects, so a script exclude won't keep Circuit files out of a plain `vitest` run at the root. Exclude them in each package's config instead, with exactly `**/*.circuit.test.*` (or a glob from Circuit's `include`). Circuit drops that one exclude for its own runs:

```ts [packages/api/vitest.config.ts]
import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: { exclude: [...configDefaults.exclude, '**/*.circuit.test.*'] },
});
```

## Next steps

- [Core concepts](/guide/concepts) explains records, coverage and verdicts.
- [Mocking tools](/guide/mocking-tools) and [Scripting models](/guide/scripting-models) cover dependency control.
- [Trials and pass rates](/guide/trials) shows how to test nondeterministic agents.
