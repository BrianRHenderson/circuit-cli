# Assertions

[← Docs home](README.md)

Circuit registers matchers on Vitest's `expect`. Vitest's standard assertions keep working alongside them.

## Matchers

| Requirement             | Matchers                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request and arguments   | `toHaveCalledTool(name)`, `toHaveCalledToolWith(name, input)`, `toHaveCalledToolTimes(name, n)`                                                                   |
| Sequence and completion | `toHaveCalledToolsInOrder(names, 'request' \| 'completion')`, `toHaveCompletedTool(name)`, `toHaveToolResult(name, result)`                                       |
| Safety                  | `toHaveNoToolErrors()`, `toHaveUsedOnlyTools(names)`                                                                                                              |
| Limits                  | `toHaveStepsAtMost(n)`, `toHaveToolCallsAtMost(n)`, `toHaveModelCallsAtMost(n)`, `toHaveTotalTokensAtMost(n)`, `toHaveCostAtMost(amount)`, `toCompleteWithin(ms)` |
| Output and evaluation   | `toMatchSchema(schema)`, `await expect(record).toSatisfy(criterion, evaluator)`                                                                                   |

Matchers work on a single execution record, a conversation turn, or a whole [conversation](conversations.md).

### Matching rules

- **Arguments and results** use recursive partial object matching. Arrays must match length exactly.
- **Order** is a subsequence of tool _requests_ by default. Pass `'completion'` to check completion order instead.
- **Steps** count model requests, including a request blocked by a budget.
- **Unknown metrics** stay `null` rather than being treated as zero.

### `toMatchSchema`

Accepts any of:

- a draft-07 JSON Schema (validated with Ajv in strict mode)
- a synchronous boolean predicate
- an object with `safeParse`, such as a Zod schema
- an object with a boolean-returning `validate`

Failure messages include the invalid JSON paths.

## Verdicts: pass, fail, inconclusive

Circuit is careful about what the evidence actually proves.

- **Absence and exact totals need complete coverage**, including under `.not`. "Never called `issueRefund`" is only decisive if the adapter declared complete tool coverage.
- **An observed violation is always decisive.** Seeing `issueRefund` in the trace fails the test regardless of coverage.
- **Incomplete evidence throws `InconclusiveError`**, which reports as inconclusive (exit code 3) rather than pass or fail.
- Argument and result checks on redacted traces conservatively return inconclusive.

## Findings

Every matcher stores a finding: matcher name, verdict, negation, expected and actual values, explanation, duration and the event IDs it cited. Read them with `findingsFor(record)` or in the trial report.

## Soft and critical checks

```ts
test('checks everything', async ({ run, soft, critical }) => {
  const record = await run(agent, { input: 'ORD-1' });

  // keeps going after a failure, but still fails the trial
  await soft(() => expect(record).toHaveNoToolErrors());

  // must pass in 100% of trials, regardless of minPassRate
  await critical(() => expect(record).not.toHaveCalledTool('deleteAccount'));

  expect(record.output).toContain('Refunded');
});
```

## Custom matchers

Define a matcher with `defineMatcher` and declare its type with module augmentation.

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

- Return `pass: null` when the evidence is insufficient.
- If the record lacks a capability listed in `requires`, the result is automatically inconclusive.
- `.not` flips boolean results only.
- Citing an event ID that doesn't exist is an error.
