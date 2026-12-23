---
description: The most-used Circuit APIs, matchers, options and commands on one page.
---

# Quick reference

The common cases on one page. Each section links to its full reference.

## Install and run

```sh
npm install --save-dev circuit-cli
npx circuit init          # optional: create circuit.config.ts
npx circuit test          # run tests
npx circuit test --watch
```

## A test

```ts
import { test, expect, defineAdapter } from 'circuit-cli';

const agent = defineAdapter<string, string>({
  name: 'support',
  capabilities: { tools: 'complete', models: 'complete' },
  async execute(input, { callTool, callModel, observe }) {
    const order = await callTool('getOrder', { id: input });
    const reply = await callModel({ order });
    return reply.type === 'text' ? reply.text : '';
  },
});

test('looks up the order', { trials: 5, minPassRate: 0.8 }, async ({ run, tools, model }) => {
  tools.mock('getOrder', { status: 'shipped' });
  model.respondWithText('It shipped.');
  const result = await run(agent, { input: 'ORD-1' });
  expect(result).toHaveCalledToolWith('getOrder', { id: 'ORD-1' });
  expect(result.output).toBe('It shipped.');
});
```

A plain function works too: `run((name: string) => 'Hi ' + name, { input: 'Ada' })`. For code that makes one model call and no tool calls, use `defineModelCall`. See [Running agents](/guide/running-agents) and [Live mode](/guide/live-mode).

## Test context

| Fixture | Use |
| --- | --- |
| `run(agent, { input, history?, budget?, timeout?, mode?, state? })` | Run once and get a frozen record. `state` reads the real record afterwards. |
| `conversation(agent, { history?, state? })` | Multi-turn chat. See [Conversations](#conversations) |
| `tools` | `mock`, `forbid`, `intercept`, `invoke` |
| `model` | `respondWithText`, `respondWithToolCall`, `respondWithToolCalls`, `respond`, `stream`, `rejectOnce`, `connect` |
| `soft(fn)` | Record a failure and keep going |
| `critical(fn)` | A check that must pass in every trial |
| `onCleanup(fn)` | Cleanup, run in reverse order |
| `trial`, `trialId`, `signal` | Trial number, ID and abort signal |

Full list: [API](/reference/api#test-context).

## Tools and models

```ts
tools.mock('getOrder', { eligible: true });                  // fixed value
tools.mock('getOrder', (input, signal) => ({ id: input }));  // function
tools.mock('pay', {}).rejectOnce(Error('down')).resolveOnce({ ok: true }).delay(50);
tools.forbid('issueRefund');                                 // blocked before dispatch
tools.intercept('getOrder', realHandler);                    // live mode only

model.respondWithToolCall('getOrder', { id: '1' }).respondWithText('Done', { tokens: 30 });
model.respondWithToolCalls([{ name: 'a', input: {} }, { name: 'b', input: {} }]);
```

Unmocked tools are blocked in mock mode. Each `callModel` consumes one scripted response. See [Mocking tools](/guide/mocking-tools) and [Scripting models](/guide/scripting-models).

## Matchers

| Checks | Matchers |
| --- | --- |
| Tool calls | `toHaveCalledTool(name)`, `toHaveCalledToolWith(name, input)`, `toHaveCalledToolTimes(name, n)` |
| Order and results | `toHaveCalledToolsInOrder(names, 'request' \| 'completion')`, `toHaveCompletedTool(name)`, `toHaveToolResult(name, result)`, `toHaveState(name, expected)` |
| Safety | `toHaveNoToolErrors()`, `toHaveUsedOnlyTools(names)` |
| Limits | `toHaveToolCallsAtMost(n)`, `toHaveModelCallsAtMost(n)`, `toHaveTokensAtMost(n)`, `toHaveCostAtMost(amount)`, `toCompleteWithin(ms)` |
| Output | `toMatchSchema(schema)`, `await expect(record).toMeetCriterion(criterion, evaluator?)` |

Absence checks such as `.not.toHaveCalledTool` need complete coverage. With partial coverage they're inconclusive. See [Matchers](/reference/matchers).

## Conversations

```ts
const chat = conversation(agent, { history: [] });
await chat.send('Where is my order?');
expect(chat.turn(1)).toHaveCalledTool('getOrder');
const alt = chat.branch(1);                       // independent history from turn 1
await chat.simulate((history) => 'Thanks');       // supply the next user message
chat.reset();
```

See [Conversations](/guide/conversations).

## Common options

Set in `circuit.config.ts`, `suiteTest(options)`, a test's options or on the CLI. Later layers win, except budgets, where the tightest limit wins.

| Option | Default | Meaning |
| --- | --- | --- |
| `trials` | `1` | Trials per test |
| `minPassRate` | `1` | Required pass rate, `0` to `1` |
| `concurrency` | `1` | Trials run at once |
| `fileConcurrency` | Vitest's | Test files run at once. Project config or `--file-concurrency` only |
| `retries` | `0` | Retries for infrastructure errors only (`InfrastructureError`, refused connections, HTTP 429/5xx from a model call) |
| `strictScripts` | off | Fail a trial with unused scripted replies. Config, suite or test only, not the CLI |
| `timeout` | `5000` | Per-execution timeout in ms |
| `trialTimeout` | `300000` | Limit for a whole trial in ms, judge calls included. Config, suite or test only, not the CLI |
| `mode` | `'mock'` | `'mock'` or `'live'` |
| `budget` / `testBudget` | `{}` | `{ modelCalls?, cost? }` per execution / per test |
| `artifacts` | `'on-failure'` | `'on-failure'`, `'always'` or `'never'` |
| `redaction` | `{}` | `{ keys?, secrets? }` |

All options: [Configuration](/reference/config).

## Verdicts and exit codes

| Verdict | Comes from | Exit code |
| --- | --- | --- |
| `pass` | Pass rate met | `0` |
| `fail` | Assertion failure, the agent threw or timed out, or pass rate not met | `1` |
| `error` | `InfrastructureError`, outages (refused connection, HTTP 429/5xx from a model call), harness faults and any other thrown error | `2` |
| `inconclusive` | `InconclusiveError` or not enough evidence | `3` |

When verdicts are mixed, the exit code follows the precedence `2` > `1` > `3` > `0`. See [Errors and exit codes](/reference/errors).

## CLI

| Command | Does |
| --- | --- |
| `circuit test [files]` | Run tests. `-t`, `--trials`, `--min-pass-rate`, `--mode`, `--reporter terminal,json,junit`, `--output json=<path>`, `--file-concurrency`, `--env-file`. `circuit test --help` lists them all |
| `circuit test --save-baseline <name>` / `--compare <name>` | Save or compare a [baseline](/guide/ci). Add `--update-baseline` to replace one |
| `circuit test --rerun <report.json>` | Rerun failures from an earlier JSON report |
| `circuit list [-t pattern]` | List tests without running them |
| `circuit inspect <file>` | Print a saved record |
| `circuit replay <file\|dir> --check <module>` | Run a check against saved records |
| `circuit diff <left> <right>` | Compare two saved traces |
| `circuit report <report.json> --out <page.html>` | Write a JSON report as an [HTML page](/guide/ci#reading-a-report-in-a-browser) |
| `circuit report <before.json> <after.json> --out <page.html>` | [Compare two runs](/guide/ci#comparing-two-runs) on a page |
| `circuit report <folder> --out <page.html>` | [Follow a folder of runs](/guide/ci#following-a-folder-of-runs) on a page |
| `circuit init` | Create `circuit.config.ts` and print the flag that keeps Circuit tests out of your own Vitest script |

All flags: [CLI](/reference/cli).

## Entry points

| Import | For |
| --- | --- |
| `circuit-cli` | Test files. Registers matchers, and re-exports `core`, `evidence` and `config` |
| `circuit-cli/core` | `runAgent`, `defineAdapter`, `defineModelCall`, `createEnvironment` outside Vitest |
| `circuit-cli/evidence` | `safeEvidence`, `saveExecution`, `loadExecution`, `evaluate`, `defineJudge`, `anthropicEvaluator`, `openAIEvaluator`, `ollamaEvaluator`, `createEvaluator`, `syntheticRecord` |
| `circuit-cli/config` | `defineConfig`, `resolveConfig` |
| `circuit-cli/ai` | `aiAgent` for the [Vercel AI SDK](/guide/ai-sdk) |
| `circuit-cli/report` | `loadReport`, `parseReport` for saved [JSON reports](/guide/ci#reading-a-report-in-a-script), `pairReports` to [compare two](/guide/ci#comparing-two-reports) |
| `circuit-cli/testing` | `checkAdapterConformance` |
