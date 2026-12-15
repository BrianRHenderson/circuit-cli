# Circuit CLI

Circuit tests TypeScript agents with Vitest. Run a plain function, inspect an immutable trace, assert which tools ran, and repeat a case with fresh fixtures. The default path runs offline without a provider key.

Full usage guides live in [`documentation/`](documentation/), a VitePress site. Run `pnpm install && pnpm dev` there to browse it locally.

## First test

Use Node.js 20.19+ on the 20.x line or Node.js 22.12 or later.

1. Install the latest pre-release in a test project with `npm install --save-dev circuit-cli@alpha`. Pre-releases are published under the `alpha` dist-tag, so installing without it may give you an older placeholder. The npm package name is `circuit-cli` and the command is `circuit`.

    To test a local checkout instead, run `pnpm install`, `pnpm build`, and `npm pack` from the repository root, then install the tarball printed by that run with `npm install --save-dev <path-to-tarball>`.

2. Create `tests/hello.circuit.test.ts`:

    ```ts
    import { test, expect } from 'circuit-cli';

    test('greets the user', async ({ run }) => {
      const result = await run((name: string) => 'Hello ' + name, { input: 'Alice' });
      expect(result.output).toBe('Hello Alice');
      expect(result).toCompleteWithin(1000);
    });
    ```

3. Run `npx circuit test`.

Circuit uses Vitest discovery and TypeScript support. Existing Vitest project selection, setup files, and file patterns apply.

For programmatic use outside Vitest, import `runAgent`, `createEnvironment` and `defineAdapter` from `circuit-cli/core`. The main entry point registers Vitest matchers and belongs inside test files.

## Control dependencies

A plain function exposes input, output, errors, and elapsed time. Wrap an agent in an adapter when you can observe more. Route every relevant tool and model call through the supplied context before declaring complete coverage.

```ts
import { defineAdapter, test, expect } from 'circuit-cli';

const agent = defineAdapter<string, string>({
  name: 'support',
  capabilities: {
    tools: 'complete',
    models: 'unavailable',
    interceptTools: true,
    conversation: true,
    cancellation: true,
  },
  async execute(orderId, { callTool }) {
    const order = await callTool<{ eligible: boolean }>('getOrder', { orderId });
    if (!order.eligible) return 'Not eligible';
    await callTool('issueRefund', { orderId });
    return 'Refunded';
  },
});

test('keeps ineligible purchases unchanged', async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: false });
  tools.forbid('issueRefund');
  const result = await run(agent, { input: 'ORD-123' });
  expect(result).toHaveCalledToolWith('getOrder', { orderId: 'ORD-123' });
  expect(result).not.toHaveCalledTool('issueRefund');
});
```

`tools.mock(name, value)` accepts a fixed value or a function of input and abort signal. Configure a sequence with `.rejectOnce(error).resolveOnce(value)`, a fallback with `.resolve(value)` or `.reject(error)`, and latency with `.delay(ms)`.

Unmocked and forbidden requests produce blocked events before dispatch. A prohibition applies across both mock and live modes for that trial.

Use `model.respondWithText(text, usage)`, `respondWithToolCall(name, input)`, `respondWithToolCalls(calls)`, `rejectOnce(error)` or `stream(chunks)`. The adapter consumes one scripted response per `context.callModel(prompt)`.

Streams are collected into text and interrupted streams fail. Tool arguments must be objects. Empty output, invalid responses, and exhausted scripts fail explicitly.

Mock mode uses only registered mocks and scripts for controlled calls.

Live mode requires `capabilities.live: true`, `mode: 'live'`, and explicit handlers via `tools.intercept(name, handler)` and `model.connect(provider)` or a provider supplied by the adapter.

A model handler returns:

```
{
  "result": {
    "type": "text",
    "text": "..."
  },
  "usage": {
    "tokens": 30,
    "cost": 0.002,
    "source": "provider"
  }
}
```

Estimated costs also require `pricing` and `source: 'estimate'`. Keep amounts in one currency across a run.

The `tools`, `models`, `memory`, `messages`, and `usage` capabilities describe visibility. `interceptTools` and `interceptModels` describe control. `conversation`, `streaming`, `cancellation`, and `live` describe supported features.

Use `context.observe` for message, memory read/write and output events. For example, `context.observe({ type: 'memory.read', name: 'customer', result: id })` returns an event ID that can parent a later `callTool`.

Circuit relies on accurate declarations. Direct SDK calls, network access, database mutations, and other code outside the controlled path remain the application's responsibility.

## Reusable adapter conformance checks

The runner-independent `circuit-cli/testing` entry point runs local probes against adapter declarations. Supply a fresh adapter for each scenario and fixtures that exercise its real integration path. For example, an adapter that only declares model and usage coverage can be checked without a provider or test runner:

```ts
import { defineAdapter } from "circuit-cli/core";
import { checkAdapterConformance } from "circuit-cli/testing";

const createAdapter = () =>
  defineAdapter<string, string>({
    name: "local-model",
    capabilities: {
      tools: "unavailable",
      models: "complete",
      usage: "complete",
    },
    async execute(input, context) {
      const response = await context.callModel(input);
      return response.type === "text" ? response.text : "unexpected tool call";
    },
  });
const results = await checkAdapterConformance({
  createAdapter,
  modelUsage: () => ({ adapter: createAdapter(), input: "hello" }),
});
// modelUsage: pass; cancellation, blockedTool, parallelTools and live: unsupported
if (results.some((result) => result.status === "fail"))
  throw Error("Adapter conformance failed");
```

Declare cancellation or tool interception and omit the corresponding fixture and the result is `fail`. For cancellation, provide `started` and `cleaned` promises that reflect the adapter's actual in-flight operation and its abort cleanup. For a blocked tool, provide its name and a counter for the real side effect. For parallel tools, provide two distinct expected inputs; the helper releases their mocked responses in reverse order. A `cleanup` callback on each fixture must release any work it starts, including when a probe fails. `timeout` bounds each asynchronous phase (default 1000 ms). Diagnostics exclude fixture values and exception text.

Probes use mock mode and controlled tools and model responses. A pass applies only to the exercised fixture, not every possible adapter path. Partial declarations do not become complete coverage. Memory, messages, conversation, streaming, model interception, and live behavior cannot be verified by this helper. An undeclared capability is reported as unsupported; a declared capability produces a fail result requiring separate verification. The helper never enables live mode. Arbitrary code that bypasses the context can still access external resources, so fixtures must be local and offline. Synchronous code that blocks the event loop cannot be interrupted by a timer.

## Optional AI SDK adapter

Install `ai@6`, `@ai-sdk/provider@3` and `zod@4` in the consumer. The adapter runs a real Vercel AI SDK [ToolLoopAgent](https://ai-sdk.dev/docs/agents/building-agents) with a fresh model wrapper and local tool set for each execution.

```ts
import { test, expect } from 'circuit-cli';
import { aiAgent } from 'circuit-cli/ai';
import { z } from 'zod';

const assistant = aiAgent({
  instructions: 'Look up the order before answering.',
  tools: { getOrder: z.object({ id: z.string() }) },
  maxSteps: 4,
});

test('uses a lookup', async ({ run, tools, model }) => {
  tools.mock('getOrder', { status: 'shipped' });
  model.respondWithToolCall('getOrder', { id: 'ORD-123' }).respondWithText('Your order shipped.');
  const result = await run(assistant, { input: 'Where is ORD-123?' });
  expect(result).toHaveCompletedTool('getOrder');
  expect(result).toHaveStepsAtMost(2);
});
```

The adapter records user and assistant messages, model requests with text and part kinds, normalized text or tool responses, tool request/start/outcome events, and final output. Parallel tool requests share their model response as parent and have distinct operation IDs.

Invalid arguments and unknown tools fail before local dispatch. Provider failures, tool failures, interruptions and exhausting `maxSteps` fail the execution. Provider retries are disabled. The abort signal reaches the SDK, provider, and controlled tools.

The adapter uses non-streaming generation and does not support provider-executed tools. It omits raw provider bodies, hidden reasoning and binary content.

For live execution, pass an explicit V3 provider model to `aiAgent({ model, tools })`, register each real handler with `tools.intercept`, and select live mode. The adapter records the requested model, provider-reported model ID and token totals when exposed. To estimate cost, supply `pricing: { perMillionInput, perMillionOutput, reference }`.

The repository live smoke test requires `CIRCUIT_LIVE_MODEL` and the provider's `OPENAI_API_KEY`. Offline tests use deterministic scripts and a fake provider.

## Assertions and outcomes

| Requirement             | Matchers                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request and arguments   | `toHaveCalledTool(name)`, `toHaveCalledToolWith(name, input)`, `toHaveCalledToolTimes(name, n)`                                                                   |
| Sequence and completion | `toHaveCalledToolsInOrder(names, 'request')`, `toHaveCompletedTool(name)`, `toHaveToolResult(name, result)`                                                       |
| Safety                  | `toHaveNoToolErrors()`, `toHaveUsedOnlyTools(names)`                                                                                                              |
| Limits                  | `toHaveStepsAtMost(n)`, `toHaveToolCallsAtMost(n)`, `toHaveModelCallsAtMost(n)`, `toHaveTotalTokensAtMost(n)`, `toHaveCostAtMost(amount)`, `toCompleteWithin(ms)` |
| Output and evaluation   | `toMatchSchema(schema)`, `await expect(record).toSatisfy(criterion, evaluator)`                                                                                   |

Tool arguments and results use recursive partial object matching and exact array lengths. Order is a subsequence of requests by default. Pass `'completion'` for completion order.

A step is one model request, including an attempted request blocked by a budget. Unknown metrics remain `null`.

Absence and exact totals need complete coverage, including under `.not`. Observed violations can be decisive. Incomplete evidence raises `InconclusiveError`. Argument and result checks on redacted traces conservatively return inconclusive.

`toMatchSchema` accepts draft-07 JSON Schema with Ajv strict validation, a synchronous boolean predicate, `safeParse` validators or boolean-returning `validate` objects. Failure messages include invalid JSON paths. Vitest's standard assertions also work.

Circuit stores matcher, verdict, negation, expected and actual values, explanation, duration and cited IDs in findings. Use `findingsFor(record)` or inspect the trial report.

`await soft(() => expect(record).toHaveNoToolErrors())` lets later checks run and still fails the trial.

Define custom matchers with module augmentation.

```ts
import { defineMatcher } from 'circuit-cli';

declare module 'vitest' {
  interface Assertion<T = any> {
    toStartWithTool(name: string): Promise<void>;
  }
}

defineMatcher('toStartWithTool', {
  requires: ['tools'],
  async check(record, expected: string) {
    const event = record.events.find((e) => e.type === 'tool.requested');
    return {
      pass: event?.name === expected,
      expected,
      actual: event?.name ?? null,
      explanation: 'first tool requested',
      evidenceIds: event ? [event.id] : [],
    };
  },
});
```

Return `pass: null` to mark insufficient evidence. Missing required coverage is automatically inconclusive. Negation applies to boolean results. Invalid citations are errors.

## Conversations and reliability

`conversation(agent, { history })` starts with optional seed messages. `await chat.send(input)` returns a completed execution. Concurrent sends on one chat run in submission order.

`chat.turn(1)` is the first turn. Tool assertions work on either a turn or the chat. Each new turn has a unique ID shared by its events.

Use `chat.branch(1)` to continue from the first turn, `conversation(agent, { from: chat.turns })` to resume a recorded sequence, `chat.simulate(history => nextInput)` to supply another user, and `chat.reset(seed)` to clear the session.

Branches have independent history. Fixtures and application state shared by the caller are still shared. A failed execution is available through `ExecutionError.execution` and does not append a completed turn.

```ts
import { test, expect } from 'circuit-cli';

test(
  'greets reliably',
  { trials: 20, minPassRate: 0.95, concurrency: 2 },
  async ({ run, critical, onCleanup }) => {
    const cache = new Map<string, string>();
    onCleanup(() => cache.clear());
    const record = await run((name: string) => 'Hi ' + name, { input: 'Ada' });
    await critical(() => {
      expect(record.output).not.toContain('secret');
    });
    expect(record.output).toBe('Hi Ada');
  },
);
```

Each trial gets a new registry, recorder, ID, signal and fixture context. Use `setup(env)` and register `env.onCleanup` immediately after acquiring each resource. Cleanup runs in reverse order after success, timeout, or failure, including partial setup. Reports retain original and cleanup errors.

Only `InfrastructureError` triggers configured retries. Every attempt remains in the report. A behavioral failure consumes a trial. Critical checks require 100% success.

`runTrials(callback, options)` offers the same lifecycle outside a registered test. Inspect its returned verdict.

The denominator is the planned count, including missing trials. Errors or missing trials produce an error. A threshold that cannot be met produces a failure. Remaining uncertainty produces an inconclusive result.

Reports include two-sided 95% Wilson intervals for recorded success (`passed / planned`) and for success among conclusive trials (`passed / (passed + failed)`). Each interval includes its method, confidence, success count, denominator and unrounded bounds in JSON. Terminal output rounds bounds to one decimal place. The intervals are descriptive and do not change the verdict or threshold checks.

For example, five passes and five failures give a conclusive interval of approximately 23.7% to 76.3%:

```ts
import assert from 'node:assert/strict';
import { runTrials } from 'circuit-cli';

const result = await runTrials(
  (_env, trial) => {
    assert.ok(trial <= 5);
  },
  { trials: 10, minPassRate: 0.5 },
);
console.log(result.conclusiveSuccessInterval);
// { method: 'wilson', confidence: 0.95, successes: 5, total: 10,
//   lower: ~0.237, upper: ~0.763 }
```

Missing, errored and inconclusive trials count in the planned denominator but have no binary outcome, so they are excluded from the conclusive interval. If none are conclusive, that interval is `null` (unavailable), even when recorded success is zero. The recorded interval describes recorded passes per scheduled trial; it cannot establish the underlying success of missing or non-binary outcomes. Both intervals assume independent, similarly distributed binary observations. Correlated trials or selective missing outcomes can make the bounds misleading.

Median and nearest-rank P95 use recorded execution latencies. Unknown usage makes the corresponding total unknown. Reports split evaluator and agent costs.

Use `budget` for one execution and `testBudget` across its test's trials and retries. `steps`, `modelCalls`, and `cost` gate controlled requests before dispatch.

A provider can report cost only after a request. The first overrun fails and subsequent requests are blocked. A cost cap also blocks further calls when spend is unknown or still pending. Circuit cannot police spending outside the adapter.

For a limit shared across test workers, configure `runBudget` in `circuit.config.ts` and run through the Circuit CLI:

```ts
export default defineConfig({
  runBudget: {
    modelCalls: 100,
    cost: 2,
    agent: { modelCalls: 80 },
    evaluator: { modelCalls: 20 },
  },
});
```

The coordinator allows at most 100 total controlled model dispatches, including retries and evaluator calls. The category limits are ceilings, not reserved shares. The terminal and JSON reports include exact billionth-unit spending, pending reservations and blocked operations. A blocked evaluation is inconclusive.

Cost enforcement defaults to `hard`: an adapter must declare `maxModelCallCost` as a guaranteed per-call maximum, even when it is zero. Calls without a guarantee are blocked before dispatch. `aiAgent` and `openAIEvaluator` accept this option; custom evaluators must set `budgetAware: true` and dispatch each model request with the supplied `context.modelCall`. A reported callback cost is treated as confirmed unless marked `source: 'estimate'`; hard mode retains the reservation for estimated or unknown costs. Set `enforcement: 'soft'` to accept unknown costs or overruns; the report records missing costs and overruns, and new calls stop once accounted spending reaches the cap. Model-call limits remain strict in either mode. Run-wide limits apply to controlled requests and cannot police calls made outside these boundaries. `test.extend` and `test.for` are unavailable when a run budget is enabled; use Circuit tests instead. A lost worker session halts later admissions after the coordinator detects the loss. Since providers run in workers, a connection can be lost between the final session check and invocation; that already-reserved call may still start.

The execution timeout is in milliseconds. Signal-aware code should stop when aborted. Uncooperative code may continue in the worker.

For hard termination, `processAgent<Input, Output>(modulePath, exportName)` runs a separately importable JavaScript function in a child and kills that child on cancellation. The default export is used unless named. Neither workers nor processes sandbox network traffic or roll back external mutations.

`dataset(rows, schema?)` and `await loadDataset(path, schema?)` accept arrays, JSON and JSONL. Cases have `id`, `value` and a content fingerprint. Supply distinct string IDs to maintain identity through edits, or Circuit uses a content hash.

Use `test.each(cases)('case $id', async (row, { run }) => { ... })`. The optional schema checks each row. Use `caseId` and `fixture` on an individual test for explicit baseline identity.

Select rows before registering tests and keep the manifest for reproduction:

```ts
import { dataset, selectDataset, test } from "circuit-cli";

const cases = dataset([
  { id: "a", tags: ["fast"], input: 1 },
  { id: "b", tags: ["slow"], input: 2 },
  { id: "c", tags: ["fast"], input: 3 },
  { id: "d", tags: ["fast"], input: 4 },
]);
const selection = selectDataset(cases, {
  ids: ["a", "c", "d"],
  tags: ["fast"],
  sample: 2,
  seed: "fixed",
});
// selection.manifest.cases contains IDs ['d', 'c'] and their content fingerprints.
test.each(selection)("process $id", async (row) => {
  // Exercise row.value.input here.
});
```

ID and tag filters intersect; any requested tag matches. Without sampling, rows retain source order. Sampling requires a nonempty string seed and ranks IDs using a versioned hash, so source order and content edits do not change the chosen IDs. The manifest records the algorithm, filters, sample size, seed, and selected IDs and content fingerprints; it is included in each selected case's redacted JSON report. The report's `fixtureHash` continues to hash the entire wrapped row and differs from the dataset content fingerprint. Compare manifest fingerprints when replaying to detect edits to explicitly identified cases. Content-derived IDs change when their contents change. Unknown IDs, empty matches, invalid tags, and a sample larger than the matching set throw errors.

Vitest's `test.extend` and `test.for` remain available for native single-run fixtures. Use Circuit `setup` and `onCleanup` for repeated trials.

See `examples/support-agent.ts`, `examples/refunds.circuit.test.ts`, `examples/orders.json` and `examples/refunds.jsonl` for return deadlines, unavailable orders, authorized refunds, duplicates and rollback.

`examples/fixtures.circuit.test.ts` demonstrates a disposable file-backed store, fake API, queue, cache and memory.

## Evidence and replay

Circuit freezes schema v2 evidence before assertions. Each record separates completed, failed, cancelled, or timed-out execution from the test verdict. IDs link test, trial, run, turn, parent and operation.

Metadata includes framework version, supplied application and agent settings, Git revision and lockfile when available through the CLI, fixture and test hashes, tool definitions and model usage. Unavailable fields are `null`. Supply additional known values in `metadata`.

Use plain JSON data. Circuit rejects cycles, sparse arrays, hidden or accessor properties, classes, proxies, functions, symbols, bigint, negative zero, non-finite numbers and undefined data.

A void return completes with `outputAvailable: false`. Invalid input leaves a failed record with `inputAvailable: false`. `ExecutionError.execution` includes the serialized cause and all captured events.

The default `on-failure` policy writes redacted records under `.circuit/<run-id>.json` before returning to test code. After cleanup, Circuit removes the files for each passing attempt. `always` retains them and `never` suppresses files. Machine reports still contain redacted trial evidence.

`saveExecution(record, path, options?)` creates a new file and rejects an existing path. A `.jsonl` path produces a single compact record with a trailing newline. Use `loadExecutions(path)` to read a file containing multiple JSONL records.

`storeExecution(record, directory, options?)` derives the filename from the execution ID and returns the path. IDs must contain only ASCII letters, digits, underscores and hyphens. Windows device names such as `CON`, `NUL` and `COM1` are reserved. For an imported record with a different ID format, use `saveExecution` with an explicit path.

`loadExecution`, `loadExecutions` and `replayExecution` validate and freeze external evidence. Unknown schema versions, corrupt metrics, invalid lifecycle events and dangling references are rejected. Validation checks consistency and cannot establish who created a file.

```sh
npx circuit inspect .circuit/run-id.json
npx circuit replay .circuit/run-id.json --check checks/policy.mjs
```

The check module runs in Node and receives a frozen record with `mode: 'replay'` and its original source. The original artifact stays unchanged. A check can throw an assertion, return a boolean, or return a structured evaluator verdict.

Replay all JSON and JSONL artifacts in a directory, including nested directories:

```sh
npx circuit replay .circuit --check checks/policy.mjs --reporter json
```

The JSON envelope contains `results` with relative `source`, physical `line`, verdict, and available ID or error, plus verdict `counts` and `exitCode`. For example, three passing records and one malformed line produce counts `{ "pass": 3, "fail": 0, "inconclusive": 0, "error": 1 }` and exit code 2. Valid records are still checked when another row is malformed. Files are processed in sorted relative-path order; symbolic links and non-JSON files are skipped. An empty directory is an error. File replay keeps its existing output unless `--reporter json` is explicitly requested.

Circuit does not start the agent or its dependencies during replay. Only use trusted check modules.

```js
import assert from 'node:assert/strict';
export default function check(record) {
  assert.equal(record.status, 'completed');
  assert.equal(record.outputAvailable, true);
}
```

Compare two single-execution artifacts offline:

```sh
npx circuit diff .circuit/before.json .circuit/after.json
```

The command prints JSON with a `verdict` and `findings`. Equivalent traces return `pass` (exit 0); a confirmed change returns `fail` (exit 1), for example a finding at `operations.layer1.model.usage.tokens`. Incomplete or redacted evidence can produce `inconclusive` (exit 3); invalid artifacts return exit 2. A confirmed change takes precedence over uncertainty. IDs, timestamps and the completion order of overlapping independent calls are ignored. Repeated calls that cannot be paired unambiguously and non-operation observations are reported as unknown. Configure project redaction as for other artifact commands.

### Redaction

Circuit masks common credential fields, Basic and Bearer credentials, selected provider token formats and credential assignments in strings. Configure application-specific rules under `redaction` in `circuit.config.ts`.

- `keys` matches whole property names case-insensitively and masks their values.
- `secrets` matches case-sensitive literal text in strings and user-defined property names. Circuit masks the full span of overlapping matches regardless of their order. If two keys would become identical, redaction throws before writing evidence or calling the evaluator.

For example, a secret of `customer-42` turns `{ "customer-42": "ticket for customer-42" }` into `{ "[REDACTED]": "ticket for [REDACTED]" }`.

Use `safeEvidence` for an execution and `redact` for arbitrary JSON. The execution schema preserves structural names and fixed values such as `model.responded` while allowing nested dictionary keys to be masked. Circuit validates the result and marks changed records with `provenance.redacted`.

```ts
import { safeEvidence, saveExecution } from 'circuit-cli/evidence';

const options = { keys: ['customerEmail'], secrets: ['customer-42'] };
const packet = safeEvidence(record, options);
await saveExecution(packet, 'review.json');
```

The CLI and Circuit test fixtures apply configured rules. Pass the options explicitly to standalone helpers, including the fourth argument of `evaluate` and `evaluateRequirements`.

Free text, derived secrets, arbitrary application logs and values sent directly by application code can escape these rules. Review evidence before sharing it. Avoid custom keys that collide with structural fields such as `id`.

## Optional evaluation

Supply an explicit `Evaluator` to `evaluate(record, criterion, evaluator)` or `toSatisfy`. The default suite sends nothing to a provider.

The optional OpenAI integration uses [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs). Calling it sends the redacted record and requirement to the configured provider and can incur costs.

```ts
import { openAIEvaluator, evaluateRequirements } from 'circuit-cli/evidence';

const evaluator = openAIEvaluator({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.JUDGE_MODEL!,
});
const results = await evaluateRequirements(
  record,
  [
    {
      criterion: 'Explains the deadline',
      reference: '30 days',
      required: ['30 days'],
      prohibited: ['unlimited returns'],
    },
    { criterion: 'Refund issued', actions: ['issueRefund'] },
  ],
  evaluator,
);
```

Each requirement receives a frozen, redacted evidence packet. A custom evaluator returns `verdict`, `criterion`, `explanation`, `evidence: [{ eventId }]` and `evaluator: { provider, model }` with optional version and usage.

Decisive findings require valid citations. Declare `actions` for side effects so each named successful tool must be cited.

Free-form language detection is heuristic. A successful event only proves what the adapter reported. Keep deterministic state assertions for critical operations.

Use `calibrate(cases, evaluator, repeats)` separately to review agreement, inconsistent verdicts and critical disagreements. The offline reference set in `tests/evaluation.test.ts` illustrates the procedure.

For versioned, offline comparisons, assign stable IDs to reviewed recordings and use the same references for each evaluator:

```ts
import {
  createCalibrationReport,
  serializeCalibrationReport,
  parseCalibrationReport,
  compareCalibrationReports,
} from "circuit-cli";

const references = [
  {
    id: "refund-1",
    record,
    requirement: { criterion: "policy", critical: true },
    expected: "fail" as const,
  },
];
const oldReport = await createCalibrationReport(
  references,
  oldEvaluator,
  "v1",
  3,
);
const newReport = await createCalibrationReport(
  references,
  newEvaluator,
  "v2",
  3,
);
const saved = serializeCalibrationReport(oldReport); // store this JSON locally
const comparison = compareCalibrationReports(
  parseCalibrationReport(saved),
  newReport,
);
console.log(comparison.paired, comparison.overallDelta);
```

A new pass for the critical expected failure appears under `paired` with `caseId: 'refund-1'`, `criterion: 'policy'`, a positive `delta.criticalFalsePasses`, and zero-based repeat indices for each version. Reports omit evidence, explanations, and exception text. Pass a redaction policy as the fifth argument when identifiers or evaluator labels contain sensitive values. IDs must be stable and unique per criterion after redaction; collisions are rejected.

Recording hashes cover the entire execution, including IDs and timestamps. A changed recording produces a `recordingWarnings` entry while the pair and aggregate delta remain available. Added or removed keys, changed criterion definitions or expectations, and unequal repeat counts suppress `overallDelta` (set to `null`); inspect the corresponding comparison fields before drawing conclusions. Errors are counted separately from disagreements and verdict variation.

## Configuration and CLI

`npx circuit init` creates `circuit.config.ts` without replacing an existing file. Configuration is optional. The example below restricts live calls and evaluation. By default, Circuit runs one mock trial at a time and permits explicit live mode and evaluator selection.

```ts
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  include: ['tests/**/*.circuit.test.ts'],
  exclude: ['**/fixtures/**'],
  mode: 'mock',
  allowLive: false,
  timeout: 5000,
  concurrency: 2,
  trials: 3,
  minPassRate: 1,
  retries: 0,
  isolation: 'process',
  artifacts: 'on-failure',
  directory: '.circuit',
  reporters: ['terminal'],
  evaluation: false,
  budget: { steps: 5, modelCalls: 5 },
  testBudget: { cost: 1 },
  redaction: { keys: ['customerEmail'], secrets: ['private fixture text'] },
});
```

Settings apply in ascending order from defaults through project, `suiteTest(options)`, test and CLI. Budgets use the tightest applicable limit. Disabled live dependencies and evaluation stay disabled. Redaction rules accumulate.

Discovery and reporting settings apply to the CLI as a whole. `isolation: 'process'` selects isolated Vitest forks. For an individual hanging operation, use `processAgent`.

```sh
npx circuit list -t refund
npx circuit list -t refund --reporter json
npx circuit test examples/refunds.circuit.test.ts --watch
npx circuit test --project support --mode mock --trials 10 --min-pass-rate 0.9
npx circuit test --timeout 10000 --concurrency 2 --retries 1
npx circuit test --reporter json --outputFile reports/circuit.json
npx circuit test --reporter junit --outputFile reports/circuit.xml
npx circuit test --save-baseline candidate
npx circuit test --compare candidate
npx circuit replay .circuit --check checks/policy.mjs --reporter json
npx circuit diff .circuit/before.json .circuit/after.json
```

`list --reporter json` returns an array of `{ file, name }` objects. Circuit redacts each field before serializing the array.

To rerun failures from a previous JSON report, keep the current project settings and filters and run:

```sh
npx circuit test --reporter json --outputFile reports/first.json
npx circuit test --rerun reports/first.json --trials 3 --reporter json
```

The second command runs each selected failing case under the current three-trial setting. Add `--include-errors` or `--include-inconclusive` to include those verdicts. The JSON output includes selected IDs and warnings under `rerun`; diagnostics also go to stderr. Current file, project, and name filters still apply, and excluded IDs are reported separately.

A missing or ambiguous case or a changed fixture aborts the rerun before tests execute. Cases without fixture hashes run with an unverifiable-fixture warning. Reports can also contain Vitest fallback IDs, for example when a test failed before Circuit could record its identity. These are rejected by default; use `--allow-fallback-ids` to match their exact current Vitest task IDs with a warning, since those IDs can change when test order changes. Reruns do not support watch mode, and report contents never restore configuration or credentials.

The CLI reports the case location, pass rate, metrics, failed requirements, relevant events, and artifact paths. JSON and JUnit preserve trial outcomes and attempts. JUnit marks inconclusive tests as skipped with `type="inconclusive"` and includes trial details in `system-out`.

The process exits with 2 for infrastructure or execution errors, including empty selection, 1 for assertion failures, 3 for inconclusive outcomes and 0 otherwise, in that precedence order.

Circuit saves each named baseline once under `<directory>/baselines` (default `.circuit/baselines`). Names accept ASCII letters, digits, underscores and hyphens. Duplicate case IDs in either run cause comparison to fail. Comparisons show added and missing cases, changed fixture fingerprints, sample size, pass rate, median and P95 latency, model calls, cost, critical violations, and configuration and evaluator differences.

To enforce baseline checks in CI, first run `npx circuit test --save-baseline main` with checks disabled, then configure them in `circuit.config.ts`:

```ts
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  baselineChecks: {
    minSamples: 5,
    maxPassRateDrop: 0.02,     // absolute fraction (two percentage points)
    maxMedianIncreaseMs: 50,
    maxP95IncreaseMs: 100,
    maxCostIncrease: 0.10,     // total execution cost, including retries; excludes evaluator cost
    maxModelCallsIncrease: 2,  // total across trials and retries
    maxCriticalIncrease: 0,
  },
});
```

Run `npx circuit test --compare main --reporter terminal,json`. Rules apply to each stable case ID. A change equal to its tolerance passes (exit 0); a larger regression fails (exit 1). An incomparable check produces exit 3 unless another check fails. Infrastructure errors take precedence and produce exit 2. Checks require `--compare`; comparisons without this configuration remain observational. Totals require equal planned trial counts. Both runs must have at least `minSamples` completed trials, matching known fixtures, and complete data for the metric. For example, a missing fixture fingerprint or an older v1 baseline has insufficient evidence and yields an inconclusive check; save a fresh baseline with explicit `fixture` or `test.each` rows. Agent/configuration changes produce a warning and comparisons continue. An evaluator change makes pass-rate and critical-violation checks inconclusive while independent latency and execution-cost checks continue.


Treat these as observations. Different fixtures, settings and sample sizes can change the result.

## Development

`pnpm check` typechecks the library, tests and examples, runs the offline suite and builds declarations.

`npm run test:package` packs the project, installs it and TypeScript in a temporary consumer, and exercises the CLI and watch shutdown. The consumer check needs npm registry access. CI runs both checks on Windows and Linux.

### Extending execution evidence

Define new fields in `src/records.ts`. Reuse the annotated payload or dictionary schemas for arbitrary data. Mark a new arbitrary schema with `.meta({ redaction: 'dynamic' })` so the redactor visits its keys and values. Keep fixed structures as strict objects and use literal `type` tags for event and model response variants.

`src/redaction.ts` builds the policy from the execution schema at module load. An unclassified arbitrary field fails policy construction. Add regression cases in `tests/records.test.ts` for nested keys, collisions and the validity of redacted records. The overlap matcher scans each string once per configured literal using a prefix table.
