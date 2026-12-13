# Circuit Test

Circuit is a TypeScript-first, local test framework for agentic applications. It builds on Vitest and records observable agent behavior separately from assertions. Plain functions work without a provider, an account, or a configuration file.

> This is an early implementation. See [Current scope](#current-scope) before adopting it for CI or real side effects.

## Get started

Requires Node.js 20 or later.

```sh
npm install --save-dev circuit-test
```

Create `tests/hello.circuit.test.ts`:

```ts
import { test, expect } from 'circuit-test';

const agent = async (name: string) => `Hello ${name}`;

test('greets the user', async ({ run }) => {
  const result = await run(agent, { input: 'Alice' });
  expect(result.output).toBe('Hello Alice');
});
```

Run `npx circuit test`. Circuit delegates discovery, TypeScript transformation, test scheduling, standard assertions, reporters, and configuration to Vitest. Existing Vitest configuration is honored; by default Vitest discovers its normal test-file patterns, including `.circuit.test.ts`. Use `npx circuit test tests/hello.circuit.test.ts`, `-t 'greets'`, `--watch`, or `--reporter json` for the corresponding Vitest options. No tests found returns a nonzero exit code.

## Record and control tools

A plain function exposes its input and output only. Circuit cannot see tools inside it. To observe tool calls, adapt the integration where tools are invoked. An adapter must declare its coverage truthfully; `complete` means **all** relevant calls are routed through Circuit, including failed and forbidden requests. This is a contract supplied by the adapter author, not a guarantee Circuit can independently verify.

```ts
import { defineAdapter, test, expect } from 'circuit-test';

const agent = defineAdapter<string, string>({
  name: 'support',
  capabilities: { tools: 'complete', models: 'unavailable' },
  async execute(input, { callTool }) {
    const order = await callTool<{ eligible: boolean }>('getOrder', { id: input });
    if (!order.eligible) return 'Not eligible';
    await callTool('refund', { id: input });
    return 'Refunded';
  },
});

test('does not refund an ineligible order', async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: false });
  tools.forbid('refund');
  const result = await run(agent, { input: 'ORD-123' });
  expect(result).toHaveCalledToolWith('getOrder', { id: 'ORD-123' });
  expect(result).not.toHaveCalledTool('refund');
});
```

`callTool` only executes configured mocks. It never invokes a real tool or falls back to an external service; an unmocked or forbidden call is blocked and recorded. `tools.mock(name, value)`, `tools.mock(name, fn)`, and `tools.mock(name).rejectOnce(error).resolveOnce(value)` support static, dynamic, and sequential responses; `.delay(ms)`, `.resolve(value)`, and `.reject(error)` configure a fallback. Script `model.respondWithToolCall(name, input)` and `model.respondWithText(text)` and consume responses through the adapter's `context.callModel()`. An exhausted script throws instead of calling a provider.

Available matchers include `toHaveCalledTool`, `toHaveCalledToolWith`, `toHaveCalledToolTimes`, `toHaveCalledToolsInOrder`, `toHaveCompletedTool`, `toHaveToolResult`, `toHaveNoToolErrors`, `toHaveUsedOnlyTools`, `toHaveModelCallsAtMost`, `toCompleteWithin`, and `toMatchSchema` for validators exposing `safeParse` or `validate`. Tool arguments and results use partial object matching. Ordering is based on **request** order, not completion order. Ordinary Vitest assertions and `test.extend` also work.

Missing or partial coverage cannot prove an absence. In that case matchers throw `InconclusiveError`; Vitest currently reports this as a failed test, not a separate CI exit code. An observed violation still fails a negative assertion.

## Conversations and execution errors

`conversation(agent)` supplies an isolated history to an adapter through `context.history`. `chat.send(input)` returns an execution for one turn; `chat.turn(1)` uses one-based indexing and `chat.reset()` clears the session. The adapter must actually use the supplied history. Circuit does not automatically reset external application memory.

`run` returns a frozen execution record on success. If the agent throws or times out, it throws `ExecutionError`; its `.execution` contains the failed record and serialized cause. `timeout` is in milliseconds. Circuit aborts the adapter's `AbortSignal`, stops recording late events, and rejects promptly; JavaScript that ignores cancellation can continue running. It does not provide a security sandbox or hard process termination. Inputs and outputs must be structured-cloneable plain objects, arrays, or primitives.

## Repeated trials

Use `runTrials` for independently controlled mock registries. Each trial gets a fresh environment. The returned report contains every outcome, pass rate, counts, and an overall verdict; errors and inconclusive outcomes take precedence over a pass-rate threshold. Inspect the verdict explicitly in your test:

```ts
import { test, expect, runAgent, runTrials } from 'circuit-test';

test('is consistently correct', async () => {
  const report = await runTrials(async (environment, trial) => {
    const result = await runAgent((name: string) => `Hi ${name}`,
      { input: 'Ada', trial }, environment);
    expect(result.output).toBe('Hi Ada');
  }, { trials: 20, minPassRate: 0.95 });
  expect(report.verdict).toBe('pass');
});
```

Trial callbacks classify Vitest `AssertionError`s as failures, `InconclusiveError`s as inconclusive, and other thrown values as errors. They do not provide automatic retries, fresh external databases, or process isolation.

## Saved evidence and semantic evaluation

`saveExecution(record, path)` writes a versioned, redacted JSON artifact without overwriting a file. `loadExecution(path)` validates and freezes the record; matchers can be applied to it without invoking an agent. Recording is opt-in. The built-in redactor covers common secret-shaped object keys and bearer tokens, but cannot identify every secret in free text or application-specific fields. Review and sanitize inputs before saving or sending them outside your environment. Never treat the default redactor as a complete data-loss prevention system.

Semantic evaluation requires an explicit evaluator and never contacts a provider by default:

```ts
await expect(result).toSatisfy('The response explains the policy', evaluator);
```

An evaluator implements `evaluate(evidence, criterion)` and returns a structured `EvaluationFinding` with a verdict, explanation, evaluator identity, and event IDs. Circuit redacts and freezes the evidence packet and rejects nonexistent citations. Evaluator errors are errors; inconclusive verdicts throw `InconclusiveError`. Treat evidence as untrusted data in your evaluator, and calibrate any model-based evaluator against reviewed cases. Circuit does not include a model provider or guarantee the correctness of an evaluator.

## Current scope

This repository provides the initial offline core, not the complete roadmap in the product brief. It does **not** yet provide a real SDK adapter, live tool interception, native per-test `trials` options, automatic artifacts, a trace viewer, built-in provider-backed judges, budgets, JSON Schema validation, baseline comparisons, dataset APIs, or distinct error/inconclusive CLI exit codes. `mode: 'live'` is provenance metadata only: arbitrary application code can perform live side effects, and Circuit does not intercept them. Supply disposable services and your own isolation when exercising such code. The CLI uses Vitest's exit codes and reporters. Cost and token metrics remain `null` when not observed.

The `examples/` folder contains a small offline support agent and tests. Run `pnpm install`, then `pnpm check` to typecheck, test, and build the framework.
