---
description: Every export of circuit-cli and its entry points.
---

# API

Circuit is one package with nine entry points. The main entry re-exports everything from `core`, `evidence` and `config`, so in test files you can import anything from `circuit-cli` except the `ai`, `openai` and `anthropic` adapters, the `report` reader and the `testing` helpers.

## `circuit-cli`

The entry point for test files. Importing it registers Circuit's matchers on Vitest's `expect`.

### `test`

```ts
test(name: string, fn: (ctx) => void | Promise<void>, timeout?: number): void
test(name: string, options: CircuitTestOptions, fn: (ctx) => void | Promise<void>): void
test.each(rows, options?: CircuitEachOptions)(name, (row, ctx) => void | Promise<void>): void
test.judge(judge, options?): void
```

A drop-in replacement for Vitest's `test` that runs the body as Circuit [trials](/guide/trials). Also has `skip`, `only`, `concurrent`, `todo` and `for`, which is the same as `each`. Vitest's `extend` is [not available](/guide/fixtures#vitest-fixtures).

`options` accepts the [config options that a test can set](/reference/config#per-suite-and-per-test-options), plus `caseId`, `fixture`, `metadata`, `evaluator`, `task` and `setup`. `test.each` takes the same options for all its rows, except `caseId` and `fixture`, which come from each row.

`test.judge(judge, { cases?, repeats?, minAgreement?, concurrency?, allowUnreviewed? })` turns each reviewed case in a judge's case file into a test. See [Judge tests](/guide/judge-tests).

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
| `fault(error)` | Record a capture failure or `ConfigurationError` that makes the attempt an error even if the callback catches it. The first fault wins; a `ConfigurationError` also stops scheduling. Circuit's `run` calls it for you |
| `attach(path)` | Keep a copy of a file with the evidence of a trial that doesn't pass. See [Attaching files](/guide/execution-records#attaching-files) |
| `trial`, `trialId`, `signal` | Trial number, ID and abort signal |
| `records`, `findings`, `artifacts` | What the trial has produced so far. Under `artifacts: 'on-failure'`, records are added to `artifacts` only after a non-passing trial ends |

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
  options: { trials: number; minPassRate?; retries?; concurrency?; timeout?; signal?; strictScripts?; setup? },
): Promise<TrialReport>
```

The trial lifecycle without a Vitest test. `timeout` limits each trial here, like `trialTimeout` in a Circuit test. Without it, a trial has no limit. `strictScripts` fails a trial that leaves scripted replies unused. Resolves with a report containing `verdict`, `planned`, `passed`, `failed`, `errors`, `inconclusive`, `missing`, `passRate`, `conclusiveSuccessInterval`, `criticalViolations`, `metrics` and every `trials` outcome. See [Confidence intervals](/guide/trials#confidence-intervals).

### `dataset(rows, schema?)` and `loadDataset(path, schema?)`

```ts
dataset<T>(rows: readonly T[], schema?: object | boolean): DatasetCase<T>[]
loadDataset<T>(path: string, schema?: object | boolean): Promise<DatasetCase<T>[]>
```

See [Datasets](/guide/datasets).

### Judge case files

| Export | Description |
| --- | --- |
| `readJudgeCases(path)` | Read and check a [case file](/guide/judge-tests#case-files). A missing file has no cases. |
| `parseJudgeCases(text, source?)` | Parse case file text. Errors name the source and line. |
| `parseJudgeCase(value)` | Check one case |
| `appendJudgeCases(path, cases, { onConflict? }?)` | Append cases, skipping any whose content is already in the file. Returns the cases added. `onConflict` gets each skipped case that has another verdict than the ones there. By default that's a warning. |
| `lintJudgeCases(cases, { judge? }?)` | Find cases with the same content and different verdicts. Returns `{ conflicts, comparedByPath }`. See [Finding labels that disagree](/guide/judge-tests#finding-labels-that-disagree). [Experimental](/guide/compatibility#experimental). |
| `defaultCaseFile(name, root?)` | `judges/<name>/cases.jsonl` under `root` |
| `judgeAgreement(verdicts, expected, critical, minAgreement)` | The rule a judge test uses to pass a case |

Types: `JudgeCase`, `JudgeTestOptions`, `AppendJudgeCasesOptions`, `JudgeCaseLint`, `JudgeCaseConflict`, `LabeledCase`.

### `selectDataset(cases, options?)`

```ts
selectDataset<T>(
  cases: readonly DatasetCase<T>[],
  options?: { ids?: string[]; tags?: string[]; sample?: number; seed?: string },
): DatasetCase<T>[]
```

Filters and deterministically samples a dataset. Pass the result to `test.each`. See [Selecting cases](/guide/datasets#selecting-cases).

## `circuit-cli/core`

For running agents outside Vitest. Importing it doesn't touch Vitest.

### `defineAdapter(adapter)`

```ts
defineAdapter<I, O>(adapter: {
  name: string;
  capabilities: Capabilities;
  metadata?: Partial<Metadata>;
  maxModelCallCost?: number;
  isInfrastructure?(error: unknown): boolean | undefined;
  execute(input: I, context: ExecutionContext): O | Promise<O>;
}): Adapter<I, O>
```

See [Adapters](/guide/running-agents#adapters).

### `controlledTools(context, tools)`

Returns functions with the same names and input types as `tools`, each routed through `context.callTool`. For agents that dispatch their own tools. See [Test your existing agent](/guide/wrapping-agents).

### `functionAdapter(fn)`

Wraps a plain function as an adapter with no tool or model coverage. `run` does this for you when given a function.

### `defineModelCall(options)`

```ts
defineModelCall<I, O = string>(options: {
  name: string;
  prompt?: (input: I) => unknown; // default: the input
  call?: (prompt: unknown, signal: AbortSignal) => MaybePromise<string | { text: string; usage?: Usage }>;
  parse?: (text: string, metadata: { usage: Readonly<Usage> }) => MaybePromise<O>; // default: the text; always called with both arguments
  metadata?: Partial<Metadata>;
  isInfrastructure?(error: unknown): boolean | undefined; // as on an adapter
}): ModelCallAdapter<I, O>

interface ModelCallAdapter<I, O> extends Adapter<I, O> {
  bind(context: ExecutionContext): (input: I) => Promise<O>;
}
```

`parse` is always called with `{ usage }` as its second argument. A function whose own optional second parameter means something else (a flag or a radix, say) gets that object instead of its default, so wrap it: `parse: (text) => myParse(text)`. `JSON.parse` is safe, since it ignores a reviver that isn't a function.

`bind(ctx)` creates a provider function for the current execution. It runs the same prompt builder and parser as a standalone call. The outer adapter supplies metadata, capabilities, cost bounds and `isInfrastructure`. Circuit records usage in the trace. Both standalone and bound parsers receive the normalized usage for that specific reply. Missing fields are absent. The function returns only the parsed output, so include any usage fields your application needs there. See [Inject a provider method](/guide/wrapping-agents#inject-a-provider-method).

An adapter for code that makes one model call and no tool calls. See [Single-call units](/guide/live-mode#single-call-units).

### `runAgent(agent, options, env?)`

```ts
runAgent<I, O>(agent: Agent<I, O>, options: RunOptions<I>, env?: Environment): Promise<CompletedExecution<I, O>>
```

Runs an agent once and resolves with its record, or rejects with `ExecutionError`. The error's `origin` says whether the agent (`'agent'`), its budget (`'budget'`), its infrastructure (`'infrastructure'`), model generation (`'interruption'`), the run around it (`'harness'`) or strict JSON capture (`'evidence'`) failed. For capture failures, inspect `error.evidenceError` for the path, reason and remediation hint.

### `createEnvironment()`

Returns `{ tools, model }`: a fresh tool registry and model script for `runAgent`.

### `citedIn(record, id)`

Finds what an evidence ID names in a record: `{ event }`, `{ state }` or `undefined`. Judges and matchers cite events and state entries by ID; only events can establish an action.

### Types

`Adapter`, `Agent`, `ExecutionContext`, `RunOptions`, `Capabilities`, `Execution`, `CompletedExecution`, `AgentEvent`, `StateEntry`, `StateReader`, `Cited`, `Message`, `Metadata`, `ModelResponse`, `ModelReply`, `Budget`, `Environment`, `Observation`.

### Schemas

Zod schemas for validating your own data: `capabilitySchema`, `messageSchema`, `metadataSchema`, `usageSchema`, `responseSchema`, `executionSchema`, `eventSchema`, `stateEntrySchema`.

### `validateExecution(value)`

Checks a whole execution record that you have as a value and returns it, or throws. `executionSchema` checks only the shape. This also checks that the parts agree, such as the output and the events. `loadExecution` does the same for a file.

## `circuit-cli/evidence`

| Export | Description |
| --- | --- |
| `saveExecution(record, path, redaction?)` | Write a record to a new file |
| `storeExecution(record, dir?, redaction?)` | Write a record named by its ID, in `.circuit/runs` by default; returns the path |
| `loadExecution(path)` | Load and validate one record |
| `loadExecutions(path)` | Load and validate every record in a JSON or JSONL file |
| `replayExecution(record)` | Return a copy with `mode: 'replay'` and `provenance.replayOf` set |
| `replay(record, check)` | Run `check` on a replay copy and return its result |
| `safeEvidence(record, redaction?)` | Redact and re-validate a record |
| `redact(value, redaction?)` | Redact any JSON value |
| `evaluate(record, criterion, evaluator, redaction?, { task, signal }?)` | Run one [evaluation](/guide/evaluation). `signal` is passed to the evaluator. The built-in judges stop on it, and a custom one has to use it. `task` is the [task under test](/guide/judges#the-task-under-test). |
| `isBudgetBlockedFinding(finding)` | True when the run budget stopped the evaluator call, so the inconclusive verdict isn't a judge's. Pass the finding `evaluate` returned, not a copy. |
| `evaluateRequirements(record, criteria, evaluator, redaction?, { task, signal, concurrency }?)` | Run several |
| `defineJudge({ name, evaluator, instructions?, rubric?, appeal? })` | Define an [AI judge](/guide/judges) for one agent, optionally with an [appeals judge](/guide/appeals) |
| `AppealError` | Thrown when the appeals judge fails. `original` holds the first verdict. |
| `anthropicEvaluator({ apiKey, model, baseURL?, maxTokens?, effort?, maxModelCallCost? })` | The built-in [Claude](/guide/judges#claude) judge |
| `openAIEvaluator({ apiKey, model, baseURL?, provider?, temperature?, effort?, maxModelCallCost? })` | The built-in OpenAI judge, or any OpenAI-compatible server via `baseURL` |
| `ollamaEvaluator({ model, baseURL?, temperature?, effort?, maxModelCallCost? })` | A local Ollama judge. No key; `baseURL` defaults to `http://localhost:11434/v1`. |
| `createEvaluator({ provider, model, apiKey?, baseURL? })` | A built-in judge [chosen by provider name](/guide/judges#choosing-a-provider-by-name) or alias. Without `baseURL`, the key defaults to `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. |
| `normalizeProvider(name)` | The canonical provider name for a name or alias, such as `'anthropic'` for `'Claude'` |
| `providerNames` | `['anthropic', 'openai', 'ollama']` |
| `syntheticRecord({ input, output, toolCalls?, id? })` | A minimal, deterministic execution record for an output that was never recorded. See [Case files](/guide/judge-tests#case-files). |
| `createStructuredModel({ provider, model, apiKey?, baseURL?, timeout? })` | A client, `(prompt, { signal }?) => reply`, that sends one prompt and gets JSON in a given shape, keyed like `createEvaluator`. `timeout` is milliseconds per call. The default is `120000`, or `30000` for `openai`, which can be too short for long replies. |

Types: `Evaluator`, `EvaluationContext`, `EvaluationScope`, `Criterion`, `EvaluationFinding`, `Judge`, `AppealingJudge`, `JudgeOptions`, `AppealsJudge`, `Appeal`, `JudgeBrief`, `EvaluatorIdentity`, `Rubric`, `AnthropicEvaluatorOptions`, `OpenAIEvaluatorOptions`, `CreateEvaluatorOptions`, `Provider`, `ProviderName`, `StructuredModel`, `StructuredPrompt`, `StructuredCallOptions`, `SyntheticRecordOptions`, `SyntheticToolCall`, `Redaction`.

An `Evaluator` may set `budgetAware: true` and receives an `EvaluationContext` as the third argument of `evaluate`: `brief`, `signal` and `modelCall`. See [Budgets](/guide/evaluation#budgets). It may also set `identity: { provider, model }` (type `EvaluatorIdentity`), which provider evaluators and judges set for you. As an appeals judge, that identity is part of the first judge's hash, so [baselines](/guide/ci) notice when the appeals judge changes.

## `circuit-cli/ai`

### `aiAgent(options?)`

Returns an adapter around a Vercel AI SDK `ToolLoopAgent` built from tool schemas. See [Vercel AI SDK](/guide/ai-sdk#options) for options. Requires the optional peers `ai@6`, `@ai-sdk/provider@3` and `zod@4`.

### `wrapAiAgent(options)`

Returns an adapter around your own AI SDK agent. `run(input, { model, tools, signal, history, mode })` builds and runs it with the injected model and tools. See [Test your existing agent](/guide/wrapping-agents#vercel-ai-sdk-agents).

#### `wrapAiAgent` options

| Option | Type | Meaning |
| --- | --- | --- |
| `name` | `string` | Adapter name shown in records and messages. |
| `run` | `(input, context) => Promise<O>` | Builds and runs your agent with the injected `model`, `tools`, `signal`, `history` and `mode`. |
| `live` | `LanguageModelV3` | Provider model used in live mode. Without it the adapter is mock-only. |
| `pricing` | `{ perMillionInput, perMillionOutput, reference }` | Estimates each live call's cost from its token counts. |
| `maxModelCallCost` | `number` | The highest cost of one provider call. Lets parallel calls overlap under a `cost` limit. A run budget counts it for a call that reports no cost. |
| `capabilities` | `Partial<Capabilities>` | Overrides the declared capabilities, for example `conversation: false`. Tools and models default to complete. |
| `agentHash` | `string` | Fingerprint stored on records so baselines notice agent changes. Defaults to none. |

### `AiSession`

`new AiSession(context, { live?, pricing? })` has a Circuit-backed `model`, `tools(toolSet)`, which routes your tools' `execute` through `context.callTool`, and `rethrow()`. `wrapAiAgent` is built on it.

### `interceptOwnTools(tools, toolSet, { except? })`

Registers each tool's own `execute` with `tools.intercept`, for live tests.

## `circuit-cli/openai`

### `wrapOpenAI(client, context, { pricing? })`

Returns the client with `create` and `parse` of `chat.completions` and `responses` routed through Circuit: scripted replies in mock mode, the real API in live mode. In mock mode, for a client with `withOptions`, any other method that sends a request through the client's `fetch` fails the execution. In live mode it is sent, and model coverage drops to `partial`. See the [limits](/guide/wrapping-agents#openai-and-anthropic-sdk-agents). Non-streaming only. Also exports `controlledTools`.

## `circuit-cli/anthropic`

### `wrapAnthropic(client, context, { pricing? })`

Returns the client with `messages.create`, and so `messages.parse`, routed through Circuit: scripted messages in mock mode, the real API in live mode. In mock mode, for a client with `withOptions`, any other method that sends a request through the client's `fetch` fails the execution. In live mode it is sent, and model coverage drops to `partial`. See the [limits](/guide/wrapping-agents#openai-and-anthropic-sdk-agents). Non-streaming only. Also exports `controlledTools`.

## `circuit-cli/report`

For tools that read JSON reports after a run. Importing it doesn't touch Vitest. See [Reading a report in a script](/guide/ci#reading-a-report-in-a-script).

| Export | Description |
| --- | --- |
| `loadReport(path)` | Read and check a JSON report file. Errors name the file. |
| `parseReport(value)` | The same for a report that is already parsed |
| `REPORT_VERSIONS` | The versions that can be read: `[1, 2]` |
| `pairReports(before, after, { experiment?, require? })` | Find the cases of two loaded reports that can be compared. See [Comparing two reports](/guide/ci#comparing-two-reports). [Experimental](/guide/compatibility#experimental), as are the next two. |
| `experimentVariables` | The names that `experiment` accepts |
| `runConditions` | `config`, `test`, `framework`, `lockfile` and `commit`. `require` accepts these, `rubric`, `judge`, `task` and the experiment variables. |

`loadReport` and `parseReport` return a `SavedReport`: `version`, `exitCode`, `errors`, `startedAt?`, `durationMs?` and `cases`.

| `SavedCase` field | Description |
| --- | --- |
| `id`, `idSource` | The case's ID. With `idSource: 'vitest'` it can change between runs. |
| `name`, `location`, `durationMs?`, `verdict`, `message` | As in the report |
| `fixtureHash`, `configHash` | Fingerprints, or `null` when the report has none |
| `configurationErrors` | `{ message, blockedTrials }` for each reason that blocked trials |
| `counts` | Trials by final verdict: `planned`, `passed`, `failed`, `errors`, `inconclusive`, `missing`, `blocked`. Blocked trials are also in `errors`. |
| `metrics?` | Totals over all attempts, as recorded: `executions`, `median`, `p95` (milliseconds for one agent run), `modelCalls`, `toolCalls`, `tokens`, `cost`, `partialTokens` and `partialCost` (the known part, when only some calls reported it), `averageCost`, token counts by kind, and `evaluator` with `calls`, `tokens`, `cost`, `averageCost` and `appeals`. `null` is a value that couldn't be measured, or a total of nothing, such as the judge cost with 0 calls. See [what they count](/guide/ci#reading-a-report-in-a-script). |
| `disagreements?` | `{ path, message }` for each verdict that nothing in the report explains |
| `trials` | `{ trial, verdict, critical, evidence, attempts }` for each trial |

An attempt has `trialId`, `verdict`, `critical`, `error?`, `mismatch?`, `evidenceError?`, `failure?`, `unansweredCalls?`, `cleanupErrors`, `evidence`, `records`, `findings` and `artifacts`. `mismatch` is `{ matcher, path, expected, actual }`, the [first difference](/guide/ci#reading-a-report-in-a-script) of a failed Vitest matcher or `toHaveState`. `failure` is `{ stage, kind, status?, code?, replies }`, and `unansweredCalls` is a list of `{ executionId, calls, replies }`. They say which [live model calls got no reply](/guide/ci#reading-a-report-in-a-script), and reports from before 1.0.1 don't have them.

`pairReports` returns `{ pairs, summary, conditions }`.

| `CasePair` field | Description |
| --- | --- |
| `id`, `name` | The case. The name is the later report's. |
| `status` | `matched`, `changed`, `uncertain`, `added` or `removed` |
| `reasons` | `{ field, problem }` for each condition that excludes the pair |
| `allowed` | Declared variables that differ, or were used with other inputs |
| `unverified` | Fields that couldn't be confirmed, without excluding the pair |
| `noted` | The `runConditions` that differ, without excluding the pair |
| `before?`, `after?` | The `SavedCase` of each report |
| `fingerprints` | `{ before?, after? }`, each with the distinct values per field: names as recorded, and hashes for the rest. `workload` has the share of the trials for each sequence of inputs, such as `2/3`, and a hash |
| `equalTrials?` | Whether both sides planned the same number of trials |

`summary` has `cases` (a count per status), `before` and `after` (`{ passRate, trials }`), `passRateChange` and `unequalTrials`.

`conditions` has `{ before, after, changed, unknown, same }` for each of `runConditions`: the values in each report, the IDs of the cases where they differ or can't be confirmed, and the number of cases where they are the same.

Types: `SavedReport`, `SavedCase`, `SavedTrial`, `SavedAttempt`, `TrialCounts`, `Disagreement`, `CaseMetrics`, `EvaluatorMetrics`, `SavedTokenCounts`, `SavedAppeals`, `SavedJudgeAppeals`, `SavedEvidenceError`, `Evidence`, `Execution`, `Finding`, `Verdict`, `ReportPairing`, `CasePair`, `PairStatus`, `PairingReason`, `PairOptions`, `Requirements`, `RequirableField`, `RunCondition`, `ConditionSummary`, `PairSummary`, `SideTotals`, `ExperimentVariable`, `ComparedField`, `Fingerprints`.

## `circuit-cli/testing`

Runner-independent helpers for adapter authors. Importing it doesn't touch Vitest.

### `checkAdapterConformance(fixtures)`

```ts
checkAdapterConformance<I, O>(fixtures: {
  createAdapter: () => Adapter<I, O>;
  cancellation?: () => CancellationScenario<I, O>;
  blockedTool?: () => BlockScenario<I, O>;
  parallelTools?: () => ParallelScenario<I, O>;
  modelUsage?: () => ModelScenario<I, O>;
  timeout?: number;
}): Promise<{ scenario: string; status: 'pass' | 'fail' | 'unverified' | 'unsupported'; diagnostic: string }[]>
```

Runs offline probes against an adapter's declared capabilities. See [Adapter conformance](/guide/adapter-conformance).

## `circuit-cli/config`

### `defineConfig(config)`

Validates and returns a partial config. Use as the default export of `circuit.config.ts`.

### `resolveConfig(...layers)`

Merges config layers with Circuit's [precedence rules](/reference/config#precedence) and returns a complete config.

### Types

`Config`, `CircuitConfig`, `BaselineChecks`.

## Errors

`ExecutionError`, `InconclusiveError`, `InfrastructureError`, `ForbiddenToolError`, `BudgetError`, `EvidenceError` and `ConfigurationError`. See [Errors and exit codes](/reference/errors).

| Helper | Description |
| --- | --- |
| `isInfrastructureError(error)` | True for an `InfrastructureError` (also as a `cause`), or an `ExecutionError` whose `origin` is `'infrastructure'`. These are the errors Circuit retries. |
| `isTransportFailure(error)` | True when the error or its `cause` chain is an `InfrastructureError`, Node's `fetch failed`, a network code such as `ECONNREFUSED`, or an HTTP 429 or 5xx `status`/`statusCode`. Circuit trusts the HTTP part only on errors from a model call. Set it as an adapter's `isInfrastructure` to trust it on everything the agent throws. |
