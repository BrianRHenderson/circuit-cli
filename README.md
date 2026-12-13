# Circuit CLI

Circuit tests agentic applications in TypeScript. Built on Vitest, it records agent behavior for assertions and debugging. Test plain functions without a provider, account, or configuration.

> This is an early implementation. See [Current scope](#current-scope) before adopting it for CI or real side effects.

## Get started

Requires Node.js 20 or later.

```sh
npm install --save-dev @hendy/circuit
```

Create `tests/hello.circuit.test.ts`:

```ts
import { test, expect } from '@hendy/circuit';

const agent = async (name: string) => `Hello ${name}`;

test('greets the user', async ({ run }) => {
  const result = await run(agent, { input: 'Alice' });
  expect(result.output).toBe('Hello Alice');
});
```

Run `npx circuit test`. Circuit uses Vitest for discovery, TypeScript, scheduling, assertions, reporting, and configuration. Existing Vitest configuration applies, and `.circuit.test.ts` files match its default patterns.

Pass a file path, `-t 'greets'`, `--watch`, or `--reporter json` to select tests or change the output. Finding no tests returns a nonzero exit code.

## Record and control tools

A plain function exposes only its input and output. To observe tools, use an adapter that routes calls through Circuit. Declare `tools: 'complete'` only if it captures **all** relevant calls, including failures and blocked requests. Circuit cannot verify that declaration.

```ts
import { defineAdapter, test, expect } from '@hendy/circuit';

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

`callTool` executes configured mocks only. It blocks and records unmocked or forbidden calls; it never falls back to a real tool.

Use `tools.mock(name, value)` for a static response or `tools.mock(name, fn)` for a dynamic one. Chain `.rejectOnce(error).resolveOnce(value)` for sequential responses, and use `.delay(ms)`, `.resolve(value)`, or `.reject(error)` to configure behavior.

Script model responses with `model.respondWithToolCall(name, input)` or `model.respondWithText(text)`. The adapter consumes them through `context.callModel()`. An exhausted script throws; it never calls a provider.

Circuit provides matchers for tool calls, arguments, counts, request order, results, errors, model call counts, and duration. These include `toHaveCalledTool`, `toHaveCalledToolWith`, `toHaveCalledToolTimes`, `toHaveCalledToolsInOrder`, `toHaveCompletedTool`, `toHaveToolResult`, `toHaveNoToolErrors`, `toHaveUsedOnlyTools`, `toHaveModelCallsAtMost`, and `toCompleteWithin`.

Tool arguments and results use partial object matching. `toMatchSchema` accepts validators with `safeParse` or `validate`. Vitest assertions and `test.extend` also work.

Missing or partial coverage cannot prove that a call did not happen. Matchers throw `InconclusiveError` when evidence is insufficient; Vitest reports it as a failed test. An observed violation still fails a negative assertion.

## Conversations and execution errors

`conversation(agent)` passes isolated history to the adapter through `context.history`. Use `chat.send(input)` for a turn, `chat.turn(1)` to retrieve the first turn, and `chat.reset()` to clear the session. The adapter must use the supplied history; Circuit does not reset external memory.

On success, `run` returns a frozen execution record. If the agent throws or times out, `ExecutionError.execution` contains the failed record and serialized cause. Inputs and outputs must be structured-cloneable plain objects, arrays, or primitives.

A `timeout` is specified in milliseconds. Circuit aborts the adapter's signal, rejects, and stops recording late events. Code that ignores cancellation may continue running; Circuit provides neither hard termination nor a security sandbox.

## Repeated trials

`runTrials` gives each trial a fresh mock environment. Its report includes every outcome, counts, pass rate, and verdict. Errors and inconclusive outcomes take precedence over the pass-rate threshold. Assert the verdict in your test:

```ts
import { test, expect, runAgent, runTrials } from '@hendy/circuit';

test('is consistently correct', async () => {
  const report = await runTrials(async (environment, trial) => {
    const result = await runAgent((name: string) => `Hi ${name}`,
      { input: 'Ada', trial }, environment);
    expect(result.output).toBe('Hi Ada');
  }, { trials: 20, minPassRate: 0.95 });
  expect(report.verdict).toBe('pass');
});
```

Trials classify Vitest `AssertionError`s as failures, `InconclusiveError`s as inconclusive, and other thrown values as errors. They do not provide retries, fresh external databases, or process isolation.

## Saved evidence and semantic evaluation

`saveExecution(record, path)` writes a versioned, redacted JSON artifact without overwriting an existing file. `loadExecution(path)` validates and freezes it so you can run matchers without invoking the agent again. Saving is opt-in.

The redactor covers common secret keys and bearer tokens, but can miss secrets in free text or custom fields. Review and sanitize data before saving it or sending it outside your environment.

Semantic evaluation requires an explicit evaluator and never contacts a provider by default:

```ts
await expect(result).toSatisfy('The response explains the policy', evaluator);
```

An evaluator implements `evaluate(evidence, criterion)` and returns an `EvaluationFinding` with a verdict, explanation, evaluator identity, and event IDs. Circuit redacts and freezes the evidence and rejects nonexistent citations. Evaluator errors propagate; inconclusive verdicts throw `InconclusiveError`.

Treat evidence as untrusted data and calibrate model-based evaluators against reviewed cases. Circuit includes no model provider and cannot guarantee an evaluator's correctness.

## Current scope

This early release is an offline core. It does not yet include a real SDK adapter, live tool interception, native per-test `trials` options, automatic artifacts, a trace viewer, provider-backed judges, budgets, JSON Schema validation, baselines, dataset APIs, or distinct CLI exit codes for errors and inconclusive results.

`mode: 'live'` is metadata only. Circuit does not intercept side effects in arbitrary application code; use disposable services and your own isolation. The CLI uses Vitest's exit codes and reporters. Unobserved cost and token metrics remain `null`.

See `examples/` for an offline support agent and tests. Run `pnpm install`, then `pnpm check` to typecheck, test, and build Circuit.
