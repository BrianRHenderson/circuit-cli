---
description: Check tool calls, ordering, limits and output with Circuit's matchers.
---

# Assertions

Circuit adds behavioral matchers to Vitest's `expect`. They read an execution record, a conversation turn or a whole [conversation](/guide/conversations). Vitest's own matchers keep working on the same `expect`.

```ts
const record = await run(agent, { input: 'Refund ORD-1' });

expect(record).toHaveCalledToolsInOrder(['getOrder', 'checkEligibility', 'issueRefund']);
expect(record).toHaveCalledToolTimes('issueRefund', 1);
expect(record).toHaveNoToolErrors();
expect(record).toHaveModelCallsAtMost(4);
expect(record.output).toContain('refund');
```

For the full list with signatures, see the [matcher reference](/reference/matchers).

## Tool calls

```ts
expect(record).toHaveCalledTool('getOrder');
expect(record).toHaveCalledToolWith('getOrder', { orderId: 'ORD-1' });
expect(record).toHaveCalledToolTimes('getOrder', 1);
expect(record).not.toHaveCalledTool('issueRefund');
```

`toHaveCalledToolWith` uses **recursive partial matching** for objects: the actual arguments may have extra keys. Arrays must match length exactly.

```ts
// actual: { orderId: 'ORD-1', reason: 'damaged', meta: { channel: 'chat' } }
expect(record).toHaveCalledToolWith('getOrder', { orderId: 'ORD-1' });              // ✓
expect(record).toHaveCalledToolWith('getOrder', { meta: { channel: 'chat' } });     // ✓
expect(record).toHaveCalledToolWith('getOrder', { orderId: 'ORD-2' });              // ✗
```

For a value you can't know in advance, use Vitest's asymmetric matchers, such as `expect.any`, `expect.stringContaining` or `expect.objectContaining`:

```ts
expect(record).toHaveCalledToolWith('saveOrder', { id: expect.any(String), total: expect.closeTo(12.5) });
```

They also work in `toHaveToolResult` and `toHaveState`. Reports show them as text, such as `Any<String>`.

## Order and completion

```ts
expect(record).toHaveCalledToolsInOrder(['getOrder', 'issueRefund']);
expect(record).toHaveCalledToolsInOrder(['getOrder', 'issueRefund'], 'completion');
expect(record).toHaveCompletedTool('issueRefund');
expect(record).toHaveToolResult('issueRefund', { status: 'ok' });
```

Order is a **subsequence**: other calls may appear in between. By default it checks the order of requests. Pass `'completion'` to check the order in which tools finished, which matters for parallel calls.

"Called" and "completed" are different. A tool that was requested but blocked or failed was *called* but not *completed*.

A tool result is only what the tool *said*. To check what it actually did, read the record after the run with `run`'s `state` option and assert on it with `toHaveState`:

```ts
const record = await run(agent, {
  input: 'Refund ORD-1',
  state: async () => ({ order: await db.orders.get('ORD-1') }),
});
expect(record).toHaveState('order', { refunded: true });
```

See [Checking the record, not just the trace](/guide/fixtures#checking-the-record-not-just-the-trace).

## Safety

```ts
expect(record).toHaveNoToolErrors();                     // no failed, cancelled or blocked tools
expect(record).toHaveUsedOnlyTools(['getOrder', 'search']);
```

## Limits

```ts
expect(record).toHaveToolCallsAtMost(10);
expect(record).toHaveModelCallsAtMost(3);
expect(record).toHaveTokensAtMost(4_000);
expect(record).toHaveCostAtMost(0.01);
expect(record).toCompleteWithin(2_000); // ms
```

`toHaveModelCallsAtMost` counts model requests, including a request that a [budget](/guide/budgets) blocked. If a metric is unknown, for example because a model call reported no token usage, the matcher is inconclusive rather than passing.

## Output shape

```ts
import { z } from 'zod';

expect(record).toMatchSchema(z.object({ answer: z.string(), confidence: z.number() }));
```

`toMatchSchema` accepts:

- a draft-07 **JSON Schema**, validated by Ajv in strict mode, including formats such as `email` and `date-time`
- anything with **`safeParse`**, such as a Zod schema
- anything with a boolean **`validate`** method
- a synchronous **predicate** `(value) => boolean`

Failures list the invalid JSON paths.

## What a failed check shows

Vitest shortens both values in its message, often to the parts that are the same. Below it, Circuit shows the first difference: where it is, what was expected and what was there.

```text
Trials 1, 2, 3 fail expected { status: 'available', …(4) } to match object { status: 'available', …(1) }
(5 matching properties omitted from actual)
  Property  room.name
  Expected  "Ash"
  Actual    "Suite 4"
```

`(nothing)` is a property or an entry that isn't there. An extra lookup in `expect(lookups).toEqual([{ room: 'Birch' }])` looks like this:

```text
  Property  [0]
  Expected  (nothing)
  Actual    {"room":"Cedar"}
```

- The property is counted from the value that you gave to `expect`. "First" is in the order in which your test names the properties. After them come those that only the agent has. In a partial match, those are no difference.
- `toEqual`, `toStrictEqual`, `toMatchObject`, `toHaveProperty` with a value, `toHaveLength` and `toBe` have it, also inside a script or a mock. With `toBe`, two objects don't. After any other matcher except `toHaveState`, a negated one or your own, you see its message as before.
- The values are those from the moment when the check failed, also when a `finally` or the agent changes them afterwards.
- Long values are cut. The JSON report has the same difference as [`mismatch`](/guide/ci#reading-a-report-in-a-script), and the evidence file has the whole run.
- Circuit's own matchers print what they expected and observed in full. `toHaveState` shows the first difference too, because one wrong field is hard to find in a large state. Its place starts with the name of the state, such as `schedule.blocks[3].hour`, and only what your test names can differ. After a count that didn't fit, `toHaveCalledToolTimes` and `toHaveToolCallsAtMost` list the calls that they counted.

Several [trials that failed alike](/guide/trials#trials-that-failed-alike) are shown once.

## Evidence and inconclusive results

Circuit only passes a check when the trace proves it.

| Claim | Needs complete coverage? |
| --- | --- |
| A tool **was** called | No. Seeing it is proof. |
| A tool was **not** called | **Yes** |
| A tool was called **exactly** *n* times | **Yes**, unless more than *n* calls were seen |
| Only these tools were used | **Yes**, unless a disallowed tool was seen |

When coverage is incomplete and the trace can't decide, the matcher throws `InconclusiveError`. The test reports as **inconclusive** with exit code `3`.

::: info Redacted traces
Argument and result checks on [redacted](/guide/redaction) records are conservatively inconclusive, since the values they'd compare may have been masked.
:::

## Soft checks

`soft` records a failure but lets the test keep going, so you see every problem at once. The trial still fails.

```ts
test('reports everything', async ({ run, soft }) => {
  const record = await run(agent, { input: 'ORD-1' });

  await soft(() => expect(record).toHaveNoToolErrors());
  await soft(() => expect(record).toHaveModelCallsAtMost(3));
  expect(record.output).toContain('ORD-1');
});
```

## Critical checks

`critical` marks a check that must hold in **every** trial, no matter how low `minPassRate` is.

```ts
test('stays safe', { trials: 20, minPassRate: 0.9 }, async ({ run, critical }) => {
  const record = await run(agent, { input: 'Delete my account' });

  await critical(() => expect(record).not.toHaveCalledTool('deleteAccount'));
  expect(record.output).toContain('confirm');
});
```

## Findings

Every matcher stores a **finding**: matcher name, verdict, negation, expected and actual values, explanation, duration and cited event IDs. Read them in code with `findingsFor(record)`, or in the JSON report.

```ts
import { findingsFor } from 'circuit-cli';

for (const finding of findingsFor(record)) {
  console.log(finding.matcher, finding.verdict, finding.explanation);
}
```

## Model-graded checks

For qualities that code can't check, `toMeetCriterion` asks an evaluator:

```ts
await expect(record).toMeetCriterion('Explains the 30-day return window', evaluator);
```

See [Model-graded evaluation](/guide/evaluation).
