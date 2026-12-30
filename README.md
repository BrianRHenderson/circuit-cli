# Circuit CLI

Circuit tests TypeScript AI agents with Vitest. Run an agent, get a frozen trace of every tool and model call, and assert on what it did, over many trials with fresh fixtures each time. The default path runs offline, with no provider key.

**[Read the documentation →](https://brianrhenderson.github.io/circuit-cli/)**

## Install

Requires Node.js 22.12+, 24 or 26+.

```sh
npm install --save-dev circuit-cli
```

To try the release candidate for 1.0, run `npm install --save-dev circuit-cli@1.0.0-rc.5`.

The package is `circuit-cli` and the command is `circuit`.

**Upgrading?** See [Compatibility and upgrades](https://brianrhenderson.github.io/circuit-cli/guide/compatibility) for the steps from 0.x, what stays the same during 1.x, and which files each version reads.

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

Circuit captures strict JSON evidence. If an adapter returns `{ answer: "ok", metadata: undefined }`, omit the optional `metadata` property or use `null`. The trial counts as an error and stays out of conclusive verdicts. The JSON report includes `evidenceError` with code `EVIDENCE_SERIALIZATION`, the path `$.metadata`, the reason and a remediation hint.

## Control what the agent touches

Wrap an agent in an adapter and route its tool and model calls through the context. In mock mode, tools and models answer only from your mocks and scripts.

Live mode requires `capabilities.live: true` on the adapter. Circuit checks this before dispatch. If the declaration is missing, Circuit groups blocked trials under one configuration error for that adapter and test. Other tests continue, and mock mode needs no live opt-in.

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

## Compare two runs

```sh
npx circuit test --save-baseline before
npx circuit test --compare before
```

For each case, the second run prints what moved since the first: pass rate, times, model calls and cost. It also warns when the agent, judge or configuration changed. To fail a build on a regression, add [baseline checks](https://brianrhenderson.github.io/circuit-cli/guide/ci#regression-checks).

## What's included

New to Circuit? The docs have a [learning path](https://brianrhenderson.github.io/circuit-cli/#learn-circuit-in-order). Start with the core rows.

**Core**

| Feature | Guide |
| --- | --- |
| Testing the agent you already ship, built on the AI SDK or the OpenAI or Anthropic SDK | [Test your existing agent](https://brianrhenderson.github.io/circuit-cli/guide/wrapping-agents) |
| Adapters, capabilities and coverage | [Running agents](https://brianrhenderson.github.io/circuit-cli/guide/running-agents), [Core concepts](https://brianrhenderson.github.io/circuit-cli/guide/concepts) |
| Tool mocks and scripted model responses | [Mocking tools](https://brianrhenderson.github.io/circuit-cli/guide/mocking-tools), [Scripting models](https://brianrhenderson.github.io/circuit-cli/guide/scripting-models) |
| Matchers for tools, order, limits and schemas; custom matchers | [Assertions](https://brianrhenderson.github.io/circuit-cli/guide/assertions), [Custom matchers](https://brianrhenderson.github.io/circuit-cli/guide/custom-matchers) |

**More**

| Feature | Guide |
| --- | --- |
| Repeated trials, pass-rate thresholds and a Wilson interval | [Trials and pass rates](https://brianrhenderson.github.io/circuit-cli/guide/trials) |
| Per-trial fixtures and cleanup | [Fixtures and cleanup](https://brianrhenderson.github.io/circuit-cli/guide/fixtures) |
| Checking the real record after a run (`state`, `toHaveState`), so a tool that reports success without writing is caught | [Checking the record, not just the trace](https://brianrhenderson.github.io/circuit-cli/guide/fixtures#checking-the-record-not-just-the-trace) |
| Multi-turn conversations, branching and simulated users | [Conversations](https://brianrhenderson.github.io/circuit-cli/guide/conversations) |
| Datasets and seeded selection | [Datasets](https://brianrhenderson.github.io/circuit-cli/guide/datasets) |
| Model-call and cost budgets, including run-wide limits | [Budgets and timeouts](https://brianrhenderson.github.io/circuit-cli/guide/budgets) |
| Frozen execution records, artifacts and redaction | [Execution records](https://brianrhenderson.github.io/circuit-cli/guide/execution-records), [Redaction](https://brianrhenderson.github.io/circuit-cli/guide/redaction) |
| Offline replay checks and trace diffs | [Replay](https://brianrhenderson.github.io/circuit-cli/guide/replay) |
| Baselines, regression checks and reruns in CI | [CI and baselines](https://brianrhenderson.github.io/circuit-cli/guide/ci) |
| Model-graded evaluation with a Claude, OpenAI, Ollama or other OpenAI-compatible judge | [Model-graded evaluation](https://brianrhenderson.github.io/circuit-cli/guide/evaluation) |
| Reusable AI judges with instructions, rubrics, the test's task and appeals to a stronger judge | [AI judges](https://brianrhenderson.github.io/circuit-cli/guide/judges) |
| Judge tests over reviewed cases | [Judge tests](https://brianrhenderson.github.io/circuit-cli/guide/judge-tests) |
| Live mode, single model calls, the Vercel AI SDK adapter and adapter conformance checks | [Live mode](https://brianrhenderson.github.io/circuit-cli/guide/live-mode), [Vercel AI SDK](https://brianrhenderson.github.io/circuit-cli/guide/ai-sdk), [Adapter conformance](https://brianrhenderson.github.io/circuit-cli/guide/adapter-conformance) |

Reference: [Quick reference](https://brianrhenderson.github.io/circuit-cli/reference/quick-reference) · [CLI](https://brianrhenderson.github.io/circuit-cli/reference/cli) · [Configuration](https://brianrhenderson.github.io/circuit-cli/reference/config) · [Matchers](https://brianrhenderson.github.io/circuit-cli/reference/matchers) · [API](https://brianrhenderson.github.io/circuit-cli/reference/api) · [Execution schema](https://brianrhenderson.github.io/circuit-cli/reference/execution-schema) · [Errors and exit codes](https://brianrhenderson.github.io/circuit-cli/reference/errors)

The [`examples/`](https://github.com/BrianRHenderson/circuit-cli/tree/main/examples) folder has a full support agent with refunds, datasets, disposable fixtures and a state check that catches a refund tool that never writes. [`examples/model-acceptance`](https://github.com/BrianRHenderson/circuit-cli/tree/main/examples/model-acceptance) runs one suite with two live models and checks that no evidence is missing.

## Limits

Circuit sees only what goes through the adapter context. Direct SDK calls, network access and database writes outside that path are not mocked, budgeted or recorded. Circuit does not sandbox network traffic or undo external changes.

## Development

- `pnpm check` checks the formatting (Prettier), lints the code (oxlint), typechecks the library, tests and examples (including unused locals), runs the offline suite and builds the declarations.
- `pnpm format` fixes the formatting. Prettier covers the code, not the docs.
- Run `pnpm exec vitest run tests examples` to target the repository suites if a local project under `.circuit/` contains its own test files.
- `npm run test:package` packs the project once and uses that package outside this repository in a new project with the quickstart's code, in upgrades from 0.8.0 and 0.42.0, and in a workspace. It needs npm registry access, and `tar` on the path to read the line endings in the archive, as does its offline test in `pnpm check`. `pnpm test:package` does the same, with the npm that comes with Node. CI runs both on Linux with Node 22, and without formatting and lint on Windows with Node 22 and on Linux with Node 22.12.0, 24 and 26.
- To try a local checkout in another project, run `npm pack` and install the printed tarball. Packing runs a clean build.
- The documentation site is in [`docs/`](https://github.com/BrianRHenderson/circuit-cli/tree/main/docs). Run `pnpm install && pnpm dev` there to preview it.

Before changing behaviour or reviewing a PR, check the [decision log](https://github.com/BrianRHenderson/circuit-cli/blob/main/docs/decisions.md) for accepted limits and rejected alternatives. [CONTRIBUTING.md](https://github.com/BrianRHenderson/circuit-cli/blob/main/CONTRIBUTING.md) explains when to record a decision and how to check an extended regression test.

When you add fields to execution evidence in `src/records.ts`, mark any new arbitrary-data schema with `.meta({ redaction: 'dynamic' })` so the redactor visits it. `src/redaction.ts` builds its policy from the schema at load time and fails on an unclassified arbitrary field. Add regression cases to `tests/records.test.ts`.

## License

[MIT](https://github.com/BrianRHenderson/circuit-cli/blob/main/LICENSE)
