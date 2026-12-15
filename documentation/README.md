# Circuit documentation

Circuit is a local-first test framework for TypeScript AI agents, built on [Vitest](https://vitest.dev). You run an agent, Circuit records an immutable trace of everything it did, and you assert on that trace: which tools ran, with what arguments, in what order, at what cost. The default path runs fully offline, with no provider key.

> Package: `circuit-cli` · Command: `circuit` · Node.js 20.19+ (20.x line) or 22.12+

## Guides

| Guide                                         | What it covers                                                     |
| --------------------------------------------- | ------------------------------------------------------------------ |
| [Getting started](getting-started.md)         | Install, write a first test, run it                                |
| [Testing agents](testing-agents.md)           | Plain functions, adapters, mocking tools and models, live mode     |
| [AI SDK adapter](ai-sdk-adapter.md)           | Testing a Vercel AI SDK `ToolLoopAgent`                            |
| [Assertions](assertions.md)                   | Built-in matchers, soft and critical checks, custom matchers       |
| [Conversations](conversations.md)             | Multi-turn chats, branching, resuming, simulated users             |
| [Reliability](reliability.md)                 | Trials, pass rates, retries, budgets, timeouts, datasets, fixtures |
| [Evidence and replay](evidence-and-replay.md) | Execution records, artifacts, `inspect`, `replay`, redaction       |
| [Model-graded evaluation](evaluation.md)      | Evaluators, the optional OpenAI judge, calibration                 |
| [Configuration](configuration.md)             | `circuit.config.ts`, every option, precedence rules                |
| [CLI reference](cli.md)                       | Commands, flags, reporters, exit codes                             |
| [Baselines in CI](baselines.md)               | Saving and comparing baselines, regression checks                  |

## Entry points

| Import                 | Use it for                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `circuit-cli`          | Inside test files. Exports `test`, `expect`, matchers and every helper below. Registers Vitest matchers on import. |
| `circuit-cli/core`     | Programmatic use outside Vitest: `runAgent`, `createEnvironment`, `defineAdapter`.                                 |
| `circuit-cli/ai`       | The optional Vercel AI SDK adapter, `aiAgent`.                                                                     |
| `circuit-cli/config`   | `defineConfig` for `circuit.config.ts`.                                                                            |
| `circuit-cli/evidence` | Saving, loading, redacting, replaying and evaluating execution records.                                            |

## A 30-second example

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

test('never refunds an ineligible order', async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: false });
  tools.forbid('issueRefund');

  const result = await run(agent, { input: 'ORD-123' });

  expect(result).toHaveCalledToolWith('getOrder', { orderId: 'ORD-123' });
  expect(result).not.toHaveCalledTool('issueRefund');
});
```

```sh
npx circuit test
```
