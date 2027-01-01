---
description: Circuit's error classes, common error messages and process exit codes.
---

# Errors and exit codes

## Error classes

### `ExecutionError`

Thrown by `run`, `runAgent` and `chat.send` when an execution doesn't complete: the agent threw, timed out or was cancelled.

```ts
try {
  await run(agent, { input });
} catch (error) {
  if (error instanceof ExecutionError) {
    error.execution.status; // 'failed' | 'cancelled' | 'timed_out'
    error.execution.events; // everything captured before the failure
    error.origin; // 'agent' | 'infrastructure' | 'interruption' | 'harness' | 'evidence' | 'budget'
  }
}
```

`origin` is `'interruption'` when a wrapped model reports an interrupted generation, such as an output limit. This is a trial error, also when the agent or the AI SDK wrapped the interruption in an error of its own. Circuit excludes it from the Wilson interval and does not automatically retry it. The `model.failed` event keeps available usage.

`origin` is `'agent'` when the agent's own code threw or timed out. That includes a timeout while a model call waits for its reply. The report [says so](/guide/live-mode#when-the-model-doesn-t-reply), and the verdict stays a failure. It's `'budget'` when a `budget` or `testBudget` stopped it, and `'infrastructure'` when the error, or any error in its `cause` chain, is one of these:

- an `InfrastructureError`
- a network failure: Node's `fetch failed`, or a code such as `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT` or `ENOTFOUND`
- an error from a model call with an HTTP 429 or 5xx `status` or `statusCode`, which provider SDKs set. The call has to go through Circuit: `chat.completions.create` or `messages.create` on a wrapped client, an AI SDK adapter, `defineModelCall` or `context.callModel`

The same status on any other error is the agent's failure, because apps use these codes for their own errors. An adapter's [`isInfrastructure`](/guide/live-mode#when-the-provider-is-down) can overrule this either way.

It's `'harness'` when the run around the agent failed: invalid run options, cancellation from outside the execution, or a [run budget](/guide/budgets#run-budgets) refusing a call.

Strict JSON capture failures have origin `'evidence'`. The `evidenceError` diagnostic carries code `EVIDENCE_SERIALIZATION`, the field path, reason and remediation hint. These errors count toward the trial total and are excluded from conclusive verdicts.

Circuit finds a capture failure through the error's `cause` chain too, so an adapter that wraps it (`throw new Error('…', { cause })`) still gets origin `'evidence'` with the original diagnostic. Capture failures while the agent runs (its output, observed events, tool results and model replies) are recorded when they happen: an agent that catches one and returns a valid answer still gets an `ExecutionError`, and a Circuit test that catches that error still records the trial as an `error`. These faults are deterministic, so they are never retried. Invalid caller data found before the agent starts (`input`, `metadata`, `history`, run options or the adapter's capabilities) has origin `'harness'`; when it is a capture problem the message starts `Invalid run options:` and `evidenceError` still gives the field path and hint.

Field paths name simple keys with dots and array items by index (`$.items.0.tag`). Any other key is bracket-quoted with JSON escaping, so `{ "user.name": … }` is `$["user.name"]` and `{ user: { name: … } }` is `$.user.name`.

When faults coincide, the first one decides. The first fault recorded during an execution stays its diagnostic; later faults don't replace it. A capture failure recorded before a timeout or cancellation keeps the execution `failed` with origin `'evidence'` (the message notes that the execution then timed out or was cancelled). A timeout or cancellation that came first stays the outcome, `timed_out` (origin `'agent'`) or `cancelled` (origin `'harness'`), and a capture failure after it is ignored. Either way the trial is excluded from conclusive verdicts except a plain agent timeout, which is a `fail`.

### `InconclusiveError`

Thrown by a matcher when the evidence can't decide. A trial that throws it is **inconclusive**, not failed. Throw it yourself from a [replay check](/guide/replay) or custom logic when you can't decide.

### `InfrastructureError`

Throw it when the environment, not the agent, broke: a sandbox didn't start, a fixture service is down, a model provider is unreachable. Throw it from the test or from inside the agent, such as a live model provider. Together with the outages listed under [`ExecutionError`](#executionerror), it's what triggers [retries](/guide/trials#retries). `isInfrastructureError(error)` tells you whether an error would be retried. Without retries, it makes the test an **error**.

```ts
throw new InfrastructureError('fixture database unavailable');
```

### `ForbiddenToolError`

What the agent receives when it calls a tool blocked with `tools.forbid`. The trace records a `tool.blocked` event, and the attempt [fails the trial](/guide/mocking-tools#forbidden-tools).

### `BudgetError`

What the agent receives when a tool or model call goes over a [budget](/guide/budgets). Circuit then ends the execution with an `ExecutionError` whose `origin` is `'budget'`. A [run budget](/guide/budgets#run-budgets) is different: a call it blocks ends the execution with origin `'harness'`, so the agent isn't blamed.

### `EvidenceError`

A value that can't be recorded as plain JSON, such as a tool result that holds a function. It makes the trial an **error**. To report a capture failure of your own, pass `new EvidenceError(path, reason)` to the test's `fault`.

### `ConfigurationError`

A setting that can't work, such as live mode with `allowLive: false`. It makes the trial an **error** and stops the remaining trials.

## How errors map to verdicts

| Thrown | Trial verdict |
| --- | --- |
| Vitest assertion failure, `AssertionError` | `fail` |
| `ExecutionError` with `origin: 'agent'` (the agent threw or timed out) or `origin: 'budget'` (it reached a `budget` or `testBudget`) | `fail` |
| A [forbidden tool](/guide/mocking-tools#forbidden-tools) was called without `allowAttempt`, also when nothing was thrown or an `InconclusiveError` was | `fail` |
| `InconclusiveError` | `inconclusive` |
| `ExecutionError` with `origin: 'infrastructure'` (retried), `origin: 'interruption'`, `origin: 'harness'` or `origin: 'evidence'` | `error` |
| `ConfigurationError`, also when the test caught it | `error`; the remaining trials are blocked |
| Anything else, including `InfrastructureError` | `error` |

::: tip Expected failures
If a test *expects* the agent to fail, catch the `ExecutionError` and assert on `error.execution`. Otherwise the uncaught error fails the trial.
:::

## Common messages

| Message | Cause | Fix |
| --- | --- | --- |
| `Unmocked tool "x" was blocked.` | The agent called a tool with no mock in mock mode | Add `tools.mock('x', …)` |
| `Adapter "<name>" requires capabilities.live: true for live mode.` | The adapter has not opted into live calls | Use a live-capable adapter with `capabilities.live: true` or run in mock mode. Wrap plain functions with `defineAdapter` for live use. |
| `Unconfigured live tool "x" was blocked. …` | Live mode, no handler. `tools.mock` applies only in mock mode. | Add `tools.intercept('x', …)` |
| `Forbidden tool "x" was blocked before execution.` | `tools.forbid('x')` | Intended. The agent gets this error. |
| `The agent tried to call forbidden tool "x". …` | The agent called it, even if it handled the error | Fix the agent, or use `tools.forbid('x', { allowAttempt: true })` to test how it recovers |
| `No scripted response remains for tool "x".` | The mock's queue ran out with no fallback | Add `.resolve(…)` or more `resolveOnce` |
| `No scripted model response remains; live fallback is disabled.` | More model calls than scripted responses | Script more responses, or check for a loop |
| `wrapOpenAI blocked POST … in mock mode. Only … can be scripted.` (or `wrapAnthropic`, `messages.create`) | The agent called another SDK method through a wrapped client in mock mode | Use one of the named methods, or route the call through [`context.callModel`](/guide/wrapping-agents#a-hand-written-agent-loop) |
| `No live model provider connected.` | Live mode with no provider | `model.connect(…)` or pass `model` to the adapter |
| `Agent failed: Invalid budget: …` | A `budget` passed straight to `runAgent`, to the native `run` fixture, or to `new BudgetLedger` has an unknown key, a negative value, or a fractional `modelCalls`. (A bad `budget` or `testBudget` in config, or in `run` inside a Circuit test, fails earlier with a `ZodError` from config validation.) | Use only `modelCalls` (a whole number) and `cost` |
| `Invalid modelCalls limit.` (and other metrics) | A metric matcher such as `toHaveModelCallsAtMost` got a negative or fractional count | Pass a whole number. `toHaveCostAtMost` and `toCompleteWithin` accept decimals |
| `budget.modelCalls 8 reached (set in …).` (or `testBudget`) | The next model call would pass this limit | Raise the limit in the place it names, or fix the loop |
| `budget.cost 0.5 reached …` or `… exceeded …` (or `testBudget`) | The limit was already spent before a call, or a call went past it | Raise the limit, or make the agent cheaper |
| `budget.cost 0.5 can't be checked …` | A successful model call reported no cost | Report `usage.cost` from your provider |
| `Live dependencies are disabled by configuration.` | `mode: 'live'` with `allowLive: false`. A `ConfigurationError`: in `run`, the trial is an error and the remaining trials are blocked | Intended in locked-down environments |
| `NOTE no model reply in an execution …` | The live model didn't answer any call of an execution, also when the test passed | See [When the model doesn't reply](/guide/live-mode#when-the-model-doesn-t-reply) |
| `No reply to a model call: …` | The live call that ended the attempt was rejected, couldn't connect, timed out or failed in another way | Check the server and the model's name. For a timeout, raise `timeout`, or give the server fewer requests at once |
| `Trial timed out after … ms. …` | Setup, the runs and the judge calls together took longer than the [trial limit](/guide/budgets#trial-limit) | Raise `trialTimeout`, or fix what hangs |
| `Scripted replies were not used: …` | [`strictScripts`](/guide/scripting-models#unused-replies) is on and the agent made fewer calls than the test scripted | Check why the agent stopped early, or remove the extra replies |
| `Model request timed out after … ms. …` | The provider of a judge or of a `createStructuredModel` client didn't answer in time | Raise its `timeout`. In a test, `retries` also helps |
| `Evaluation is disabled.` | `toMeetCriterion` with `evaluation: false` | Intended in locked-down environments |
| `toMeetCriterion was not awaited, …` (or a custom matcher, or `soft`) | The test function returned while the check was still running | Write `await expect(record).toMeetCriterion(…)`. If it has its `await`, look at the function around it: `soft` and `critical` need one too, and `forEach` never waits, so use a `for` loop |
| `No tests discovered. …` | No file matches `include`, or the files on the command line | Check `include` in `circuit.config.ts`, and the file names. If a file was found but couldn't be loaded, the report has that error instead |
| `No tests selected.` | No test name matches `-t`. Capitals count | Correct the pattern |
| `All selected tests were skipped.` | Every test that was found has `skip` or `todo` | Remove the `skip`, or select other tests |
| `An explicit evaluator is required.` | `toMeetCriterion` with no evaluator | Pass one, or set the test's `evaluator` option |
| `Unknown option --trails. Did you mean --trials?` | An option one or two edits away from a Circuit option, where swapping two adjacent letters is one edit | Correct the spelling |
| `Option … was given twice, or with a value it does not take.` | A repeated option, or a value on a switch such as `--verbose=true` | Give it once. Only `--output` can be repeated |
| `Invalid --trials "abc". …` (and other options) | A value the option doesn't accept | Use a value from [the options table](/reference/cli#options) |
| `Invalid config in …:` | `circuit.config.ts` has an unknown setting or a bad value. Each problem is on its own line | Fix the settings it lists. See [Configuration](/reference/config) |
| `baselineChecks needs a baseline: …` | Checks are configured but no baseline named | Add `--compare <name>`, or `--save-baseline <name>` to save the first one |
| `Baseline … not found (…).` | `--compare` names a baseline that isn't in the [baseline folder](/guide/ci#where-to-keep-baselines) | Save it first, restore it in CI, or fix the name |
| `Baseline … already exists (…).` | `--save-baseline` with a name that's taken | Add `--update-baseline` to replace it, or use another name |
| `Baseline … can't be used (…): …` | The file isn't valid JSON, was edited by hand, or has the format of another Circuit version | Save it again, or upgrade Circuit if the file is newer |
| `Baseline not saved: …` | The run exited `2`, two cases share an ID, or the file couldn't be written. With `--watch`, only the first run can be saved | Fix the cause it names and run again. For duplicate IDs, supply distinct `caseId` values. With `--watch`, restart the command. The reports are already written |
| `Baseline comparison failed: …` | The run couldn't be compared with the `--compare` baseline, for example because two cases share an ID | Fix the cause it names. For duplicate IDs, supply distinct `caseId` values |
| `--update-baseline requires --save-baseline.` | `--update-baseline` alone | Add `--save-baseline <name>` |
| `--update-baseline cannot be used with --rerun, which runs only the selected cases.` | Both flags together | Update the baseline from a full run |
| `--outputFile needs one machine reporter in --reporter.` | `--outputFile` with zero or two machine reporters | Use `--output json=<path>` or `--output junit=<path>` |
| `Two reports have the same --output path: …` | Both paths name one file. On Windows and macOS, `r.txt` and `R.txt` usually do | Give each report its own file |
| `terminal and json would mix on stdout.` | Two reporters without a file, from `--reporter` or `reporters` | Write one of them to a file with `--output` |
| `runBudget.modelCalls … reached.` or `runBudget.cost … reached: … spent.` | The [run budget](/guide/budgets#run-budgets) refused a call | Raise the limit or make fewer calls |
| `runBudget.cost … can't be checked: a model call reported no cost, …` | A call under a run budget with a `cost` limit has no cost and no `maxModelCallCost` | [Set `maxModelCallCost`](/guide/budgets#what-a-call-costs) on the judge or adapter |
| `Lost the run budget: …` | A worker couldn't reach the CLI, which keeps the run budget | Run the tests again. If it repeats, check that local connections to `127.0.0.1` are allowed. |
| `Evaluator must declare budget-aware model dispatch` | A custom evaluator under a run budget without `budgetAware: true` | Route calls through `context.modelCall` and set `budgetAware: true` |
| `fileConcurrency must be configured at project scope or with --file-concurrency.` | `fileConcurrency` in `suiteTest` or test options | Move it to `circuit.config.ts` |
| `runBudget must be configured at project scope. …`, or the same for `include`, `exclude`, `reporters`, `baselineChecks` or `state` | That setting in `suiteTest` or test options | Move it to `circuit.config.ts` |
| `runBudget needs the Circuit CLI. Run the tests with circuit test.` | A run budget with Vitest run directly | Run `circuit test` |
| `test.extend is unsupported: …` | Vitest's extended fixtures run once, without Circuit's trials, settings or report | Use `setup` and `onCleanup`, or import `test` from `vitest` |
| `Pass the options, such as timeout, with the rows: …` | Options before the callback of `test.each` or `test.for`, or a timeout after it | `test.each(rows, options)(name, callback)` |
| `The appeal of judge … must be an evaluator or a judge.` | `appeal: { judge }`, the form before 0.29.0 | Pass the appeals judge itself: `appeal: judge` |
| `The appeals judge failed, so the first verdict (…) can't count: …` | An `AppealError`: the appeals judge threw, for example because its provider was down | Fix the cause. Outages are retried with `retries`. |
| `Rerun flags require --rerun.` | `--include-errors`, `--include-inconclusive` or `--allow-fallback-ids` alone | Add `--rerun <report.json>` |
| `--rerun cannot be used with --watch.` | Both flags given | Drop one |
| `Rerun report has no selected cases.` | Nothing in the report matches the selected verdicts | Add `--include-errors` or `--include-inconclusive`, or there's nothing to rerun |
| `Replay supports only --reporter json.` | Another reporter passed to `replay` | Use `--reporter json` or omit it |
| `Expected one execution per artifact.` | `circuit diff` given a file with several records | Split the file, or pick one record |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Everything passed |
| `1` | At least one assertion failure |
| `2` | Infrastructure or execution error, empty or entirely skipped test selection, or interrupted run |
| `3` | At least one inconclusive result |

Precedence is `2` > `1` > `3` > `0`. `circuit test`, `circuit list`, `circuit replay` and `circuit diff` all follow it.

One code comes from Node: `--env-file` with a file that is missing exits with `9`, because Node reads that option before Circuit starts.

With [`baselineChecks`](/guide/ci#regression-checks), a regression beyond tolerance exits `1` and a check that can't be compared exits `3`. A [rerun](/guide/ci#rerunning-failures) whose cases are missing, ambiguous or changed exits `2` before any test runs.
