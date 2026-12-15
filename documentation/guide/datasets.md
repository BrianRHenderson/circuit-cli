---
description: Drive tests from JSON or JSONL cases with stable identities.
---

# Datasets

Load test cases from data files and run one test per case. Each case keeps a stable identity across edits, which [baselines](/guide/ci) rely on.

```jsonl [tests/refunds.jsonl]
{"id": "ORD-1", "allowed": true}
{"id": "ORD-3", "allowed": false}
{"id": "ORD-7", "allowed": false}
```

```ts
import { test, expect, loadDataset } from 'circuit-cli';

const cases = await loadDataset<{ id: string; allowed: boolean }>('tests/refunds.jsonl');

test.each(cases)('refund policy for $id', async ({ value }, { run, tools }) => {
  tools.mock('getOrder', { id: value.id, eligible: value.allowed });
  tools.mock('issueRefund', { ok: true });

  const record = await run(agent, { input: 'Refund ' + value.id });

  if (value.allowed) expect(record).toHaveCompletedTool('issueRefund');
  else expect(record).not.toHaveCalledTool('issueRefund');
});
```

## Loading

```ts
const fromFile = await loadDataset<Row>('cases.json');   // JSON array
const fromLines = await loadDataset<Row>('cases.jsonl'); // one object per line
const inline = dataset<Row>([{ id: 'a', input: 'hi' }]);
```

Both accept an optional draft-07 JSON Schema as the second argument. Every row is validated, and errors name the row number and case ID.

```ts
const cases = await loadDataset('cases.jsonl', {
  type: 'object',
  required: ['id', 'input'],
  properties: { id: { type: 'string' }, input: { type: 'string' } },
});
```

## Cases

Each case is a frozen object:

| Field | Description |
| --- | --- |
| `id` | The row's own `id` string if it has one, otherwise a content hash |
| `value` | The row itself |
| `fingerprint` | SHA-256 of the row's content |

::: tip Give rows IDs
Without an `id`, editing a row changes its hash, so a baseline sees a removed case and an added one instead of a changed case. Distinct string IDs keep history intact.
:::

IDs must be unique and non-empty. Datasets must be non-empty arrays.

## `test.each`

`test.each(cases)(name, fn)` registers one Circuit test per row. `$id` in the name is replaced by the case ID. The callback receives the row first and the test context second.

Each test's baseline identity comes from the test name and the case ID, and the row is hashed as its fixture, so a changed row shows up as a changed fixture in comparisons.

## Single tests

For a hand-written test, set the identity explicitly:

```ts
test('refund happy path', { caseId: 'refund-happy', fixture: orders }, async ({ run }) => {
  // ...
});
```
