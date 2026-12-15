import { afterAll, expect, test as unit } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dataset,
  fingerprint,
  loadDataset,
  selectDataset,
  suiteTest,
  type TestReport,
} from '../src/index.js';

const values = [
  { id: 'a', tags: ['fast'], value: 1 },
  { id: 'b', tags: ['slow'], value: 2 },
  { id: 'c', tags: ['fast', 'slow'], value: 3 },
  { id: 'd', tags: ['fast'], value: 4 },
];

unit('replays the same seeded selection across shuffled JSON and JSONL and detects edits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'selection-'));
  try {
    const json = join(dir, 'rows.json'),
      jsonl = join(dir, 'rows.jsonl');
    await writeFile(json, JSON.stringify(values));
    await writeFile(
      jsonl,
      [...values]
        .reverse()
        .map((row) => JSON.stringify(row))
        .join('\n'),
    );
    const options = {
      ids: ['d', 'a', 'c'],
      tags: ['fast'],
      sample: 2,
      seed: 'fixed',
    };
    const first = selectDataset(await loadDataset(json), options);
    const shuffled = selectDataset(await loadDataset(jsonl), {
      ...options,
      ids: ['c', 'a', 'd'],
    });
    expect(first.manifest).toEqual(shuffled.manifest);
    expect(first.manifest.cases.map((row) => row.id)).toEqual(['d', 'c']);
    const changed = selectDataset(
      dataset(values.map((row) => (row.id === 'c' ? { ...row, value: 99 } : row))),
      options,
    );
    expect(changed.manifest.cases.map((row) => row.id)).toEqual(['d', 'c']);
    expect(changed.manifest.cases[1]!.fingerprint).not.toBe(first.manifest.cases[1]!.fingerprint);
    expect(selectDataset(dataset([{ value: 1 }])).rows[0]!.id).not.toBe(
      selectDataset(dataset([{ value: 2 }])).rows[0]!.id,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

unit('validates the complete dataset and intersects IDs with any requested tag', () => {
  const rows = dataset(values);
  expect(
    selectDataset(rows, {
      ids: ['d', 'a', 'b'],
      tags: ['fast', 'slow'],
    }).rows.map((r) => r.id),
  ).toEqual(['a', 'b', 'd']);
  expect(selectDataset(rows, { ids: ['d', 'a'], tags: ['slow', 'fast'] }).rows.map((r) => r.id)).toEqual([
    'a',
    'd',
  ]);
  expect(() => selectDataset([...rows, rows[3]!], { ids: ['a'] })).toThrow('duplicate');
  expect(() =>
    selectDataset(
      dataset([
        { id: 'a', tags: ['fast'] },
        { id: 'b', tags: 1 },
      ]),
      { ids: ['a'] },
    ),
  ).toThrow('Tags');
  expect(() => selectDataset([{ ...rows[0]!, fingerprint: 'wrong' }])).toThrow('fingerprint');
  expect(() => selectDataset(rows, { ids: ['missing'] })).toThrow('Unknown');
  expect(() => selectDataset(rows, { tags: ['missing'] })).toThrow('no rows');
  for (const sample of [0, -1, 1.5, 5])
    expect(() => selectDataset(rows, { sample, seed: 'fixed' })).toThrow();
  expect(() => selectDataset(rows, { sample: 1 })).toThrow('seed');
  expect(() => selectDataset(rows, { ids: [] })).toThrow();
});

const selection = selectDataset(dataset([{ id: 'secret-id', tags: ['secret-tag'], value: 1 }]), {
  tags: ['secret-tag'],
});
const circuit = suiteTest({
  artifacts: 'never',
  redaction: { secrets: ['secret'] },
});
const tasks: (() => TestReport)[] = [];
circuit.each(selection)('stable $id', async (row, ctx) => {
  expect(row.value.value).toBe(1);
  tasks.push(() => (ctx.task.meta as { circuit: TestReport }).circuit);
});
circuit.each(selection.rows)('stable $id', async (_row, ctx) => {
  tasks.push(() => (ctx.task.meta as { circuit: TestReport }).circuit);
});
afterAll(() => {
  expect(tasks).toHaveLength(2);
  const [selected, array] = tasks.map((task) => task());
  expect(selected!.testId).toBe(array!.testId);
  expect(selected!.fixtureHash).toBe(array!.fixtureHash);
  expect(selected!.fixtureHash).toBe(fingerprint(selection.rows[0]));
  expect(selected!.datasetSelection).toEqual({
    ...selection.manifest,
    filters: { ids: null, tags: ['[REDACTED]-tag'] },
    cases: [{ id: '[REDACTED]-id', fingerprint: selection.rows[0]!.fingerprint }],
  });
  expect(JSON.stringify(selected)).not.toContain('secret');
  expect(array!.datasetSelection).toBeUndefined();
});
