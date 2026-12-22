---
description: Drive tests from JSON or JSONL cases with stable identities.
---

# Datasets

Load test cases from data files and run one test per case. Each case keeps a stable identity across edits, which [baselines](/guide/ci) rely on.

When validating external rows, use a JSON schema you control. Circuit compiles the schema with Ajv. Keep it in trusted project code and treat incoming rows as data.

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

Both accept an optional draft-07 JSON Schema as the second argument, including formats such as `email`. Every row is validated, and errors name the row number and case ID.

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

Pass options for all rows after the rows. They are the [options of `test`](/reference/api#test), such as `trials`, `task`, `evaluator` and `setup`:

```ts
test.each(cases, { trials: 5, minPassRate: 0.8, task: 'Answer refund questions.' })(
  'refund policy for $id',
  async ({ value }, { run }) => {
    // ...
  },
);
```

`test.for` does the same as `test.each`.

Rows must be plain JSON, because each one is hashed. A function, a `Date` or an `undefined` property is an error when the file loads. Put a key in the row instead, and look the value up in the callback.

Each test's baseline identity comes from the test name and the case ID, and the row is hashed as its fixture, so a changed row shows up as a changed fixture in comparisons.

## Selecting cases

`selectDataset` picks a subset of cases before you register tests: by ID, by tag, or a seeded random sample. The same inputs always select the same cases, and the result carries a manifest you can keep to reproduce the run.

```ts
import { dataset, selectDataset, test } from 'circuit-cli';

const cases = dataset([
  { id: 'a', tags: ['fast'], input: 1 },
  { id: 'b', tags: ['slow'], input: 2 },
  { id: 'c', tags: ['fast'], input: 3 },
  { id: 'd', tags: ['fast'], input: 4 },
]);

const selection = selectDataset(cases, {
  ids: ['a', 'c', 'd'],
  tags: ['fast'],
  sample: 2,
  seed: 'fixed',
});

test.each(selection)('process $id', async ({ value }, { run }) => {
  // Runs for 'd' and 'c'
});
```

`test.each` accepts the selection directly.

| Option | Description |
| --- | --- |
| `ids` | Keep only these case IDs |
| `tags` | Keep rows whose `tags` array contains **any** of these tags |
| `sample` | Pick this many of the matching rows |
| `seed` | **Required with `sample`.** A non-empty string |

`ids` and `tags` intersect: a row must pass both. Without `sample`, rows keep their source order.

### Deterministic sampling

Sampling ranks the matching IDs with a versioned hash of the seed and each ID (`circuit-dataset-selection-v1`). So:

- the same seed picks the same IDs on every machine
- reordering the source file doesn't change the pick
- editing a row's contents doesn't change the pick, as long as it has an explicit `id`

Change the seed to draw a different sample.

### The manifest

```ts
selection.manifest;
// {
//   algorithm: 'circuit-dataset-selection-v1',
//   filters: { ids: ['a', 'c', 'd'], tags: ['fast'] },
//   sample: 2,
//   seed: 'fixed',
//   cases: [{ id: 'd', fingerprint: '…' }, { id: 'c', fingerprint: '…' }],
// }
```

The manifest is included, redacted, in the JSON report of each selected case. When you replay a selection later, compare its fingerprints with the current dataset to spot rows that were edited since.

::: info Two different hashes
The manifest's `fingerprint` hashes the row's content. The report's `fixtureHash` hashes the whole wrapped case that `test.each` passes as the fixture. They're not interchangeable.
:::

### Errors

`selectDataset` validates the whole dataset first, then throws when:

- an ID in `ids` doesn't exist
- `tags` is invalid, or a row's `tags` isn't an array of strings
- nothing matches the filters
- `sample` is larger than the number of matching rows, or is given without a seed

## Single tests

For a hand-written test, set the identity explicitly:

```ts
test('refund happy path', { caseId: 'refund-happy', fixture: orders }, async ({ run }) => {
  // ...
});
```
