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
    expect(first).toEqual(shuffled);
    expect(first.map((row) => row.id)).toEqual(['d', 'c']);
    const changed = selectDataset(
      dataset(values.map((row) => (row.id === 'c' ? { ...row, value: 99 } : row))),
      options,
    );
    expect(changed.map((row) => row.id)).toEqual(['d', 'c']);
    expect(changed[1]!.fingerprint).not.toBe(first[1]!.fingerprint);
    expect(selectDataset(dataset([{ value: 1 }]))[0]!.id).not.toBe(
      selectDataset(dataset([{ value: 2 }]))[0]!.id,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

unit('checks the tags of every row and intersects IDs with any requested tag', () => {
  const rows = dataset(values);
  expect(
    selectDataset(rows, {
      ids: ['d', 'a', 'b'],
      tags: ['fast', 'slow'],
    }).map((r) => r.id),
  ).toEqual(['a', 'b', 'd']);
  expect(selectDataset(rows, { ids: ['d', 'a'], tags: ['slow', 'fast'] }).map((r) => r.id)).toEqual([
    'a',
    'd',
  ]);
  expect(() =>
    selectDataset(
      dataset([
        { id: 'a', tags: ['fast'] },
        { id: 'b', tags: 1 },
      ]),
      { ids: ['a'] },
    ),
  ).toThrow('Case b: tags must be an array of strings.');
  expect(() => selectDataset([...rows, rows[3]!], { ids: ['a'] })).toThrow('Duplicate case ID: d');
  expect(() => selectDataset([{ id: 'a', tags: ['fast'] }] as never)).toThrow('dataset or loadDataset returns');
  expect(() => selectDataset(rows, { ids: ['missing'] })).toThrow('Unknown');
  expect(() => selectDataset(rows, { tags: ['missing'] })).toThrow('no rows');
  for (const sample of [0, -1, 1.5, 5])
    expect(() => selectDataset(rows, { sample, seed: 'fixed' })).toThrow();
  expect(() => selectDataset(rows, { sample: 1 })).toThrow('seed');
  expect(() => selectDataset(rows, { ids: [] })).toThrow();
});

const selection = selectDataset(dataset(values), { ids: ['b'] });
const reports: (() => TestReport)[] = [];
suiteTest({ artifacts: 'never' }).each(selection)('selected $id', async (row, ctx) => {
  expect(row.value.value).toBe(2);
  reports.push(() => (ctx.task.meta as { circuit: TestReport }).circuit);
});
afterAll(() => {
  expect(reports).toHaveLength(1);
  expect(reports[0]!().fixtureHash).toBe(fingerprint(selection[0]));
});
