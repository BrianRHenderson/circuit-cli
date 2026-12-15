---
description: Every export of circuit-cli and its entry points.
---

# API

Circuit is one package with five entry points. The main entry re-exports everything from `core`, `evidence` and `config`, so in test files you can import anything from `circuit-cli`.

## `circuit-cli`

The entry point for test files. Importing it registers Circuit's matchers on Vitest's `expect`.

### `test`

```ts
test(name: string, fn: (ctx) => void | Promise<void>, timeout?: number): void
test(name: string, options: CircuitTestOptions, fn: (ctx) => void | Promise<void>): void
test.each(rows)(name, (row, ctx) => void | Promise<void>): void
```

A drop-in replacement for Vitest's `test` that runs the body as Circuit [trials](/guide/trials). Also has `skip`, `only`, `concurrent`, `todo`, `extend` and `for`.

`options` accepts any [config option](/reference/config#options) plus `caseId`, `fixture`, `metadata`, `evaluator` and `setup`.

#### Test context

| Fixture | Description |
| --- | --- |
| `run(agent, options)` | Run an agent once. See [Running agents](/guide/running-agents#run-options). |
| `conversation(agent, options?)` | Start a [conversation](/guide/conversations) |
| `tools` | Tool registry: `mock`, `forbid`, `intercept`, `invoke` |
| `model` | Model script: `respondWithText`, `respondWithToolCall`, `respondWithToolCalls`, `respond`, `stream`, `rejectOnce`, `connect` |
| `soft(fn)` | Run a check, record failure, continue |
| `critical(fn)` | Run a check that must pass in every trial |
| `onCleanup(fn)` | Register cleanup, run in reverse order |
| `trial`, `trialId`, `signal` | Trial number, ID and abort signal |
| `records`, `findings`, `artifacts` | What the trial has produced so far |

Vitest's own test context (`task`, `expect`, `skip`, …) is available too.

### `suiteTest(options)`

Returns a `test` function whose tests inherit `options`. See [per-suite options](/reference/config#per-suite-and-per-test-options).

### `expect`

Vitest's `expect`, re-exported with Circuit's [matchers](/reference/matchers) registered.

### `defineMatcher(name, definition)`

Registers a [custom matcher](/guide/custom-matchers).

### `findingsFor(subject)`

Returns the findings recorded against a record or conversation.

### `runTrials(callback, options)`

```ts
runTrials(
  callback: (env: TrialEnvironment, trial: number) => void | Promise<void>,
  options: { trials: number; minPassRate?; retries?; concurrency?; timeout?; signal?; setup? },
): Promise<TrialReport>
```

The trial lifecycle without a Vitest test. Resolves with a report containing `verdict`, `planned`, `passed`, `failed`, `errors`, `inconclusive`, `missing`, `passRate`, `criticalViolations`, `metrics` and every `trials` outcome.

### `processAgent(modulePath, exportName?)`

```ts
processAgent<I, O>(modulePath: string, exportName = 'default'): Adapter<I, O>
```

Runs an exported function in a child process that's killed on cancellation. See [Hard termination](/guide/budgets#hard-termination).

### `dataset(rows, schema?)` and `loadDataset(path, schema?)`

```ts
dataset<T>(rows: readonly T[], schema?: object | boolean): DatasetCase<T>[]
loadDataset<T>(path: string, schema?: object | boolean): Promise<DatasetCase<T>[]>
```

See [Datasets](/guide/datasets).

## `circuit-cli/core`

For running agents outside Vitest. Importing it doesn't touch Vitest.

### `defineAdapter(adapter)`

```ts
defineAdapter<I, O>(adapter: {
  name: string;
  capabilities: Capabilities;
  metadata?: Partial<Metadata>;
  execute(input: I, context: ExecutionContext): O | Promise<O>;
}): Adapter<I, O>
```

See [Adapters](/guide/running-agents#adapters).

### `functionAdapter(fn)`

Wraps a plain function as an adapter with no tool or model coverage. `run` does this for you when given a function.

### `runAgent(agent, options, env?)`

```ts
runAgent<I, O>(agent: Agent<I, O>, options: RunOptions<I>, env?: Environment): Promise<CompletedExecution<I, O>>
```

Runs an agent once and resolves with its record, or rejects with `ExecutionError`.

### `createEnvironment()`

Returns `{ tools, model }`: a fresh tool registry and model script for `runAgent`.

### Types

`Adapter`, `Agent`, `ExecutionContext`, `RunOptions`, `Capabilities`, `Execution`, `CompletedExecution`, `AgentEvent`, `Message`, `Metadata`, `ModelResponse`, `ModelReply`, `Budget`, `Environment`.

### Schemas

Zod schemas for validating your own data: `capabilitySchema`, `messageSchema`, `metadataSchema`, `usageSchema`, `responseSchema`, `executionSchema`, `eventSchema`.

## `circuit-cli/evidence`

| Export | Description |
| --- | --- |
| `saveExecution(record, path, redaction?)` | Write a record to a new file |
| `storeExecution(record, dir?, redaction?)` | Write a record named by its ID; returns the path |
| `loadExecution(path)` | Load and validate one record |
| `loadExecutions(path)` | Load and validate every record in a JSON or JSONL file |
| `replayExecution(record)` | Return a copy with `mode: 'replay'` and `provenance.replayOf` set |
| `replay(record, check)` | Run `check` on a replay copy and return its result |
| `safeEvidence(record, redaction?)` | Redact and re-validate a record |
| `redact(value, redaction?)` | Redact any JSON value |
| `evaluate(record, criterion, evaluator, redaction?)` | Run one [evaluation](/guide/evaluation) |
| `evaluateRequirements(record, criteria, evaluator, redaction?)` | Run several |
| `openAIEvaluator({ apiKey, model })` | The built-in OpenAI judge |
| `calibrate(cases, evaluator, repeats?)` | Measure a judge's agreement |

Types: `Evaluator`, `Criterion`, `EvaluationFinding`, `Redaction`.

## `circuit-cli/ai`

### `aiAgent(options?)`

Returns an adapter around a Vercel AI SDK `ToolLoopAgent`. See [Vercel AI SDK](/guide/ai-sdk#options) for options. Requires the optional peers `ai@6`, `@ai-sdk/provider@3` and `zod@4`.

## `circuit-cli/config`

### `defineConfig(config)`

Validates and returns a partial config. Use as the default export of `circuit.config.ts`.

### `resolveConfig(...layers)`

Merges config layers with Circuit's [precedence rules](/reference/config#precedence) and returns a complete config.

### Types

`Config`, `CircuitConfig`, `BaselineChecks`.

## Errors

`ExecutionError`, `InconclusiveError`, `InfrastructureError` and `ForbiddenToolError`. See [Errors and exit codes](/reference/errors).
