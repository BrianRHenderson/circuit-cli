import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test as unit } from 'vitest';
import { dataset, selectDataset, suiteTest, test } from '../src/index.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
beforeAll(() => {
  sandbox = createCliSandbox('circuit-test-forms-');
}, 60_000);
afterAll(() => sandbox?.remove());

interface Case {
  name: string;
  report: {
    planned: number;
    fixtureHash: string;
    trials: { attempts: { records: { provenance: Record<string, unknown> }[] }[] }[];
  };
}
unit('test.each and test.for run trials with the suite settings and their own options', { timeout: 60_000 }, () => {
  writeFileSync(
    join(sandbox.dir, 'forms.test.js'),
    `import { suiteTest, dataset, selectDataset } from './dist/index.js';
     const test = suiteTest({ trials: 2 });
     const body = async (row, { run }) => { await run(() => 'ok', { input: row }); };
     test.for([1, 2])('for %i', body);
     const cases = selectDataset(dataset([{ id: 'a', value: 1 }]), {});
     let set = 0;
     test.each(cases, { trials: 3, metadata: { requestedModel: 'm-1' }, setup: () => { set++; } })('each $id', async (row, ctx) => {
       if (set !== ctx.trial) throw Error('setup did not run for this trial');
       await body(row, ctx);
     });`,
  );
  const result = spawnSync(process.execPath, [sandbox.cli, 'test', 'forms.test.js', '--reporter', 'json'], {
    cwd: sandbox.dir,
    encoding: 'utf8',
  });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  const cases: Case[] = JSON.parse(result.stdout).cases;
  expect(cases.map((c) => [c.name, c.report.planned])).toEqual([
    ['for 1', 2],
    ['for 2', 2],
    ["each 'a'", 3],
  ]);
  expect(new Set(cases.map((c) => c.report.fixtureHash)).size).toBe(3);
  expect(cases[2]!.report.trials[0]!.attempts[0]!.records[0]!.provenance.requestedModel).toBe('m-1');
});

unit('test.extend says what to use instead', () => {
  expect(() => (test as unknown as { extend(fixtures: object): void }).extend({})).toThrow(
    'Use the setup option and onCleanup',
  );
});

unit('options in the wrong place are refused', () => {
  const register = test.each([1]) as unknown as (name: string, ...rest: unknown[]) => void;
  const place = 'test.each(rows, options)(name, callback)';
  expect(() => register('row %i', { trials: 2 }, () => {})).toThrow(place);
  expect(() => register('row %i', () => {}, 5000)).toThrow(place);
});

// Checked by the compiler: each form keeps the type of its rows.
suiteTest().for([{ id: 'typed', n: 1 }], { task: 'Add one.' })('$id row', async ({ n }, { run }) => {
  expect((await run((value: number) => value + 1, { input: n })).output).toBe(2);
});
test.each(selectDataset(dataset([{ id: 'chosen', value: 2 }]), {}), { minPassRate: 1 })(
  '$id row',
  async ({ value }) => {
    expect(value.value).toBe(2);
  },
);
