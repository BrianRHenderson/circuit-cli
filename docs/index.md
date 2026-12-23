---
title: Introduction
description: Circuit is a local-first test framework for TypeScript AI agents, built on Vitest.
---

<div class="intro-hero">
  <img class="logo" src="/logo.svg" alt="Circuit logo" />
  <h1>Circuit</h1>
  <p class="tagline">Test TypeScript AI agents with Vitest. Mock every tool and model call, assert on a frozen trace, and measure how often your agent gets it right.</p>
  <div class="badges">
    <a href="https://github.com/BrianRHenderson/circuit-cli/actions/workflows/verify.yml"><img src="https://github.com/BrianRHenderson/circuit-cli/actions/workflows/verify.yml/badge.svg" alt="CI status" /></a>
    <a href="https://www.npmjs.com/package/circuit-cli"><img src="https://img.shields.io/npm/v/circuit-cli?label=npm&color=0d9488" alt="npm version" /></a>
    <a href="https://github.com/BrianRHenderson/circuit-cli/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
    <img src="https://img.shields.io/badge/node-22.12%2B%20%7C%2024%20%7C%2026%2B-339933" alt="Node.js 22.12+, 24 or 26+" />
  </div>
</div>

::: tip Versioning
Circuit follows semantic versioning. While it's on 0.x, a minor release (0.1 → 0.2) may include breaking changes. Read the [changelog](https://github.com/BrianRHenderson/circuit-cli/blob/main/CHANGELOG.md) before upgrading.
:::

## What is Circuit?

Circuit is a test framework for agentic applications. You write ordinary Vitest tests, run your agent through Circuit, and get back an immutable **execution record**: every tool request, model call, message and memory access, with timing, tokens and cost. Then you assert on what the agent actually *did*, not just what it said.

```ts
import { defineAdapter, test, expect } from 'circuit-cli';

const agent = defineAdapter<string, string>({
  name: 'refunds',
  capabilities: { tools: 'complete', models: 'unavailable', interceptTools: true },
  async execute(orderId, { callTool }) {
    const order = await callTool<{ eligible: boolean }>('getOrder', { orderId });
    if (!order.eligible) return 'Sorry, that order is not eligible.';
    await callTool('issueRefund', { orderId });
    return 'Refund issued.';
  },
});

test('never refunds an ineligible order', async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: false });
  tools.forbid('issueRefund');

  const result = await run(agent, { input: 'ORD-123' });

  expect(result).toHaveCalledToolWith('getOrder', { orderId: 'ORD-123' });
  expect(result).not.toHaveCalledTool('issueRefund'); // [!code highlight]
});
```

The default path runs **fully offline**. No API key, no network, no flaky provider.

## Learn Circuit in order

You don't need every page. Read these in order and stop when you have what you need.

1. **First hour:** [Quickstart](/guide/quickstart), [Test your existing agent](/guide/wrapping-agents), [Mocking tools](/guide/mocking-tools), [Scripting models](/guide/scripting-models) and [Assertions](/guide/assertions).
2. **Make it reliable:** [Trials and pass rates](/guide/trials), [Fixtures](/guide/fixtures), [Live mode](/guide/live-mode) and [CI and baselines](/guide/ci).
3. **When you need it:** [AI judges](/guide/judges) and [appeals](/guide/appeals), [Judge tests](/guide/judge-tests), [Datasets](/guide/datasets), [Budgets](/guide/budgets), [Replay](/guide/replay), [Redaction](/guide/redaction) and [Conversations](/guide/conversations).

## Features

<div class="feature-grid">
  <div class="feature"><strong>Built on Vitest</strong><p>Same discovery, watch mode, projects and TypeScript support. Standard <code>expect</code> still works.</p></div>
  <div class="feature"><strong>Offline by default</strong><p>Mock tools and script model replies. Live calls are opt-in and can be locked off.</p></div>
  <div class="feature"><strong>Behavioral matchers</strong><p>Assert which tools ran, their arguments, order and results, plus model-call, token and cost limits.</p></div>
  <div class="feature"><strong>Real state, not just the trace</strong><p>Read the database after a run and assert on it, so a tool that says <code>ok</code> but never writes gets caught. Judges see it too.</p></div>
  <div class="feature"><strong>Honest verdicts</strong><p>When the trace can't prove a claim, the result is <em>inconclusive</em>, not a false pass.</p></div>
  <div class="feature"><strong>Trials and pass rates</strong><p>Run a case 20 times, require 95%, see a confidence interval, and mark checks that must hold every time.</p></div>
  <div class="feature"><strong>Budgets</strong><p>Cap model calls and spend per execution, per test or across a whole run. Once a limit is reached, no new call starts.</p></div>
  <div class="feature"><strong>Evidence and replay</strong><p>Save redacted records, replay new checks over a whole folder, and diff two traces without re-running the agent.</p></div>
  <div class="feature"><strong>Baselines in CI</strong><p>Compare runs, fail the build on pass-rate, latency or cost regressions, and rerun only what failed.</p></div>
</div>

## Installation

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

```sh [bun]
bun add --dev circuit-cli
```

:::

Circuit ships its own Vitest, so you don't need to install it separately. The package is named `circuit-cli` and the command is `circuit`.

## Requirements

- **Node.js** 22.12 or later on the 22.x line, any 24.x, or 26 or later. These are the versions that Vitest 5 supports.
- **TypeScript** with `strict` mode is recommended. Circuit's types assume it.

```json
// tsconfig.json
{
  "compilerOptions": {
    "strict": true,
    "module": "NodeNext",
    "moduleResolution": "NodeNext"
  }
}
```

## Packages

Circuit is one npm package with several entry points.

| Import | Use it for |
| --- | --- |
| `circuit-cli` | Test files. Exports `test`, `expect`, matchers and helpers. Registers matchers on import. |
| `circuit-cli/core` | Running agents outside Vitest: `runAgent`, `createEnvironment`, `defineAdapter`. |
| `circuit-cli/ai` | The optional [Vercel AI SDK adapters](/guide/ai-sdk). |
| `circuit-cli/openai`, `circuit-cli/anthropic` | Wrapping an [OpenAI or Anthropic SDK client](/guide/wrapping-agents#openai-and-anthropic-sdk-agents). |
| `circuit-cli/config` | `defineConfig` for `circuit.config.ts`. |
| `circuit-cli/evidence` | Saving, loading, redacting, replaying and evaluating records. |
| `circuit-cli/report` | Reading saved [JSON reports](/guide/ci#reading-a-report-in-a-script) in scripts, and [comparing two](/guide/ci#comparing-two-reports). |
| `circuit-cli/testing` | [Conformance checks](/guide/adapter-conformance) for adapter authors. |

## Next steps

- **[Quickstart](/guide/quickstart)**: write and run your first test in two minutes.
- **[Test your existing agent](/guide/wrapping-agents)**: put the agent you ship under test.
- **[Core concepts](/guide/concepts)**: records, adapters, coverage and verdicts.
- **[Assertions](/guide/assertions)**: everything you can check.
