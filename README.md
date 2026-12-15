# Circuit CLI

Circuit tests TypeScript AI agents with Vitest. Run an agent, get a frozen trace of every tool and model call, and assert on what it did, over many trials with fresh fixtures each time. The default path runs offline, with no provider key.

**[Read the documentation →](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/index.md)**

## Install

Requires Node.js 20.19+ (on 20.x) or 22.12+.

```sh
npm install --save-dev circuit-cli@alpha
```

Pre-releases are published under the `alpha` tag, so install with `@alpha`. Without it you may get an older placeholder. The package is `circuit-cli` and the command is `circuit`.

## First test

```ts
// tests/hello.circuit.test.ts
import { test, expect } from 'circuit-cli';

test('greets the user', async ({ run }) => {
  const result = await run((name: string) => 'Hello ' + name, { input: 'Alice' });
  expect(result.output).toBe('Hello Alice');
  expect(result).toCompleteWithin(1000);
});
```

```sh
npx circuit test
```

Circuit uses Vitest's discovery and TypeScript support, so your existing Vitest projects, setup files and file patterns still apply.

## Control what the agent touches

Wrap an agent in an adapter and route its tool and model calls through the context. In mock mode, tools and models answer only from your mocks and scripts.

```ts
import { defineAdapter, test, expect } from 'circuit-cli';

const agent = defineAdapter<string, string>({
  name: 'support',
  capabilities: { tools: 'complete', models: 'unavailable', interceptTools: true },
  async execute(orderId, { callTool }) {
    const order = await callTool<{ eligible: boolean }>('getOrder', { orderId });
    if (!order.eligible) return 'Not eligible';
    await callTool('issueRefund', { orderId });
    return 'Refunded';
  },
});

test('keeps ineligible purchases unchanged', { trials: 10 }, async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: false });
  tools.forbid('issueRefund');
  const result = await run(agent, { input: 'ORD-123' });
  expect(result).toHaveCalledToolWith('getOrder', { orderId: 'ORD-123' });
  expect(result).not.toHaveCalledTool('issueRefund');
});
```

## What's included

| Feature | Guide |
| --- | --- |
| Adapters, capabilities and coverage | [Running agents](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/running-agents.md), [Core concepts](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/concepts.md) |
| Tool mocks and scripted model responses | [Mocking tools](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/mocking-tools.md), [Scripting models](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/scripting-models.md) |
| Matchers for tools, order, limits and schemas; custom matchers | [Assertions](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/assertions.md), [Custom matchers](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/custom-matchers.md) |
| Repeated trials, pass-rate thresholds and Wilson intervals | [Trials and pass rates](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/trials.md) |
| Per-trial fixtures and cleanup | [Fixtures and cleanup](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/fixtures.md) |
| Multi-turn conversations, branching and simulated users | [Conversations](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/conversations.md) |
| Datasets and seeded selection | [Datasets](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/datasets.md) |
| Step, model-call and cost budgets, including run-wide limits | [Budgets and timeouts](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/budgets.md) |
| Frozen execution records, artifacts and redaction | [Execution records](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/execution-records.md), [Redaction](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/redaction.md) |
| Offline replay checks and trace diffs | [Replay](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/replay.md) |
| Baselines, regression checks and reruns in CI | [CI and baselines](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/ci.md) |
| Model-graded evaluation and calibration | [Model-graded evaluation](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/evaluation.md) |
| Live mode, the Vercel AI SDK adapter and adapter conformance checks | [Live mode](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/live-mode.md), [Vercel AI SDK](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/ai-sdk.md), [Adapter conformance](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/guide/adapter-conformance.md) |

Reference: [Quick reference](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/reference/quick-reference.md) · [CLI](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/reference/cli.md) · [Configuration](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/reference/config.md) · [Matchers](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/reference/matchers.md) · [API](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/reference/api.md) · [Execution schema](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/reference/execution-schema.md) · [Errors and exit codes](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/reference/errors.md)

The [`examples/`](https://github.com/BrianRHenderson/circuit-cli/tree/main/examples) folder has a full support agent with refunds, datasets and disposable fixtures.

## Limits

Circuit sees only what goes through the adapter context. Direct SDK calls, network access and database writes outside that path are not mocked, budgeted or recorded. Neither worker threads nor `processAgent` child processes sandbox network traffic or undo external changes.

## Development

- `pnpm check` typechecks the library, tests and examples, runs the offline suite and builds the declarations.
- `npm run test:package` packs the project, installs it in a temporary consumer and exercises the CLI. It needs npm registry access. CI runs both checks on Windows and Linux.
- To try a local checkout in another project, run `pnpm build && npm pack` and install the printed tarball.
- The documentation site is in [`documentation/`](https://github.com/BrianRHenderson/circuit-cli/blob/main/documentation/). Run `pnpm install && pnpm dev` there to preview it.

When you add fields to execution evidence in `src/records.ts`, mark any new arbitrary-data schema with `.meta({ redaction: 'dynamic' })` so the redactor visits it. `src/redaction.ts` builds its policy from the schema at load time and fails on an unclassified arbitrary field. Add regression cases to `tests/records.test.ts`.

## License

[MIT](https://github.com/BrianRHenderson/circuit-cli/blob/main/LICENSE)
