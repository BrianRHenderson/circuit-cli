---
description: Signatures and semantics of every built-in matcher.
---

# Matchers

All matchers are registered on Vitest's `expect` when you import `circuit-cli`. They accept an execution record, a conversation turn or a conversation unless noted.

**Coverage** shows when a matcher needs complete coverage to give a decisive answer. Without it, the matcher throws `InconclusiveError`. See [Evidence and inconclusive results](/guide/assertions#evidence-and-inconclusive-results).

## Tools

### `toHaveCalledTool(name)`

The tool was requested at least once.

- **Coverage:** needed to prove absence (`.not`) or a failed positive check.

### `toHaveCalledToolWith(name, input)`

Some request to the tool had arguments matching `input`, using recursive partial object matching and exact array length. `input` can contain Vitest's asymmetric matchers, such as `expect.any(String)`.

- **Coverage:** needed unless a match was seen. Inconclusive on redacted records.

### `toHaveCalledToolTimes(name, count)`

The tool was requested exactly `count` times.

- **Coverage:** needed, unless more than `count` calls were seen.

### `toHaveCalledToolsInOrder(names, order?)`

`names` appear as a subsequence of tool requests (`order: 'request'`, the default) or completions (`order: 'completion'`).

- **Coverage:** needed unless the sequence was found.

### `toHaveCompletedTool(name)`

The tool succeeded at least once (`tool.succeeded`).

- **Coverage:** needed unless a success was seen.

### `toHaveToolResult(name, result)`

Some successful call to the tool returned a value matching `result`, using partial matching.

- **Coverage:** needed unless a match was seen. Inconclusive on redacted records.

### `toHaveState(name, expected)`

The state entry `name`, read by the run's [`state` option](/guide/fixtures#checking-the-record-not-just-the-trace), matches `expected`, using partial matching. On a conversation, only the latest turn counts.

- **Errors** when no entry has that name (on a conversation, on the latest turn). Inconclusive on redacted records.

### `toHaveNoToolErrors()`

No `tool.failed`, `tool.cancelled` or `tool.blocked` events.

- **Coverage:** needed to pass. Any error seen is decisive.

### `toHaveUsedOnlyTools(names)`

Every requested tool is in `names`.

- **Coverage:** needed to pass. A disallowed tool seen is decisive.

## Limits

Each compares a value from `record.metrics`. If the metric is `null` (unknown), the result is inconclusive.

| Matcher | Metric | Limit |
| --- | --- | --- |
| `toHaveStepsAtMost(n)` | `steps` | Non-negative integer |
| `toHaveToolCallsAtMost(n)` | `toolCalls` | Non-negative integer |
| `toHaveModelCallsAtMost(n)` | `modelCalls` | Non-negative integer |
| `toHaveTotalTokensAtMost(n)` | `tokens` | Non-negative integer |
| `toHaveCostAtMost(amount)` | `cost` | Non-negative number |
| `toCompleteWithin(ms)` | `durationMs` | Non-negative number |

`toHaveTokensAtMost` and `toCostAtMost` are aliases.

## Output

### `toMatchSchema(schema)`

Circuit compiles JSON schemas with Ajv. Use a trusted schema from your project to validate model output.

The value matches `schema`. Use it on `record.output` or any other value.

| Schema form | Example |
| --- | --- |
| JSON Schema (draft-07, Ajv strict, with formats) | `{ type: 'object', required: ['answer'] }` |
| `safeParse` validator | `z.object({ answer: z.string() })` |
| `validate` object | `{ validate: (v) => typeof v === 'string' }` |
| Predicate | `(v) => typeof v === 'string'` |

Failure messages include invalid JSON paths.

## Evaluation

### `toMeetCriterion(criterion, evaluator?)`

Asks an evaluator whether the record satisfies `criterion`, a string or [requirement object](/guide/evaluation#requirements). Uses the test's `evaluator` option when none is passed. Must be awaited.

```ts
await expect(record).toMeetCriterion('Explains the return window', judge);
```

Throws if evaluation is disabled or no evaluator is available.

::: info Renamed in 0.4.0
This matcher was `toSatisfy` until 0.4.0, which clashed with Vitest's own `toSatisfy(predicate)`. `expect(record).toSatisfy(criterion)` still works in 0.4.x and 0.5.x with a deprecation warning, and will be removed in a later release. `toSatisfy` with a function is Vitest's predicate check again.
:::

## Helpers

| Export | Description |
| --- | --- |
| `defineMatcher(name, { requires?, check })` | Register a [custom matcher](/guide/custom-matchers) |
| `findingsFor(subject)` | Findings recorded for a record or conversation |
| `soft(fn)` | Test-context fixture: record a failure and continue |
| `critical(fn)` | Test-context fixture: a check that must pass in every trial |
