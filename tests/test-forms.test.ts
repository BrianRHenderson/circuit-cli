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

unit('setup matchers share the pending checks of their own trial attempt', { timeout: 60_000 }, () => {
  writeFileSync(
    join(sandbox.dir, 'setup-matchers.test.js'),
    `import { test, expect } from './dist/index.js';
     import { syntheticRecord } from './dist/evidence.js';
     const record = syntheticRecord({ input: 'x', output: 'ok' });
     const pending = { evaluate: () => new Promise(() => {}) };
     const ready = { evaluate: async ({ events }) => ({
       verdict: 'pass', criterion: 'Good', explanation: 'OK', evidence: [{ eventId: events.at(-1).id }],
       evaluator: { provider: 'local', model: 'judge' },
     }) };
     for (const explicit of [false, true]) {
       test(explicit ? 'explicit' : 'inherited', {
         evaluator: explicit ? ready : pending, trials: 2, concurrency: 2,
         async setup({ trial }) {
           if (trial === 1) void expect(record).toMeetCriterion('Good', explicit ? pending : undefined);
           else await expect(record).toMeetCriterion('Good', ready);
         },
       }, () => {});
     }`,
  );
  const result = spawnSync(process.execPath, [sandbox.cli, 'test', 'setup-matchers.test.js', '--reporter', 'json'], {
    cwd: sandbox.dir,
    encoding: 'utf8',
  });
  const { cases } = JSON.parse(result.stdout);
  expect(cases).toHaveLength(2);
  for (const item of cases) {
    expect(item.report, item.name).toMatchObject({
      verdict: 'error',
      passed: 1,
      errors: 1,
      trials: [
        { verdict: 'error', error: expect.stringContaining('toMeetCriterion was not awaited') },
        { verdict: 'pass' },
      ],
    });
  }
  expect(result.status).toBe(2);
});

unit('a missing judge record only affects the case that needs it', { timeout: 60_000 }, () => {
  const cases = join(sandbox.dir, 'reviewed.jsonl');
  writeFileSync(
    cases,
    JSON.stringify({
      id: 'missing',
      criterion: 'quality',
      record: 'missing.json',
      reviewed: true,
      expected: 'pass',
    }),
  );
  writeFileSync(
    join(sandbox.dir, 'evidence.test.js'),
    `import { defineJudge, test } from './dist/index.js';
     const judge = defineJudge({
       name: 'review', instructions: 'Check the answer.', rubric: { quality: { criterion: 'Useful' } },
       evaluator: { evaluate() { throw Error('must not judge'); } },
     });
     test.judge(judge, { cases: 'reviewed.jsonl' });
     test('ordinary', () => {});`,
  );
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [sandbox.cli, 'test', 'evidence.test.js', '--reporter', 'json', ...args], {
      cwd: sandbox.dir,
      encoding: 'utf8',
    });
  const selected = run('-t', 'ordinary');
  expect(selected.status, selected.stderr + selected.stdout).toBe(0);
  const all = run();
  expect(all.status, all.stderr).toBe(2);
  expect(JSON.parse(all.stdout).cases).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'ordinary', verdict: 'pass' }),
      expect.objectContaining({ verdict: 'error', message: expect.stringContaining('missing.json') }),
    ]),
  );
  writeFileSync(join(sandbox.dir, 'missing-report.json'), all.stdout);
  const rerun = run('--rerun', 'missing-report.json', '--include-errors', '--allow-fallback-ids');
  expect(rerun.status, rerun.stderr).toBe(2);
  expect(JSON.parse(rerun.stdout)).toMatchObject({
    cases: [],
    errors: [expect.stringContaining('Judge record unavailable')],
  });
});

unit(
  'test.for accounts for missing and unreadable array slots without losing later indices',
  { timeout: 60_000 },
  () => {
    writeFileSync(
      join(sandbox.dir, 'slots.test.js'),
      `import { test } from './dist/index.js';
     const rows = [1, , 3, 4];
     Object.defineProperty(rows, 2, { get() { throw Error('row unavailable'); } });
     test.for(rows)('input %#', (value) => { if (value !== 1 && value !== 4) throw Error('unexpected row'); });`,
    );
    const result = spawnSync(process.execPath, [sandbox.cli, 'test', 'slots.test.js', '--reporter', 'json'], {
      cwd: sandbox.dir,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout).cases).toMatchObject([
      { name: 'input 0', verdict: 'pass' },
      { name: 'input 1 (row 2)', verdict: 'error', message: expect.stringContaining("Row 2 can't be used.") },
      { name: 'input 2 (row 3)', verdict: 'error', message: expect.stringContaining("Row 3 can't be used.") },
      { name: 'input 3', verdict: 'pass' },
    ]);
  },
);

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
    ['each a', 3],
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

test.each([{ id: 'independent', items: [] as number[] }], { trials: 3 })(
  'each trial has its own mutable row $id',
  (row) => {
    expect(row.items).toEqual([]);
    row.items.push(1);
  },
);

unit(
  'falsy soft failures, unfinished critical checks and actual execution modes reach the report',
  { timeout: 60000 },
  () => {
    writeFileSync(
      join(sandbox.dir, 'guards.test.js'),
      `import {test,defineAdapter} from './dist/index.js';
 test('soft', async ({soft})=>{await soft(()=>{throw false})});
 test('critical', ({critical})=>{void critical(async()=>{await new Promise(r=>setTimeout(r,50));throw Error('late')}).catch(()=>{})});
 const agent=defineAdapter({name:'mode',capabilities:{tools:'complete',models:'complete',live:true},execute:async()=> 'ok'});
 for(const mode of ['mock','live'])test(mode,async({run})=>{await run(agent,{input:'x',mode})});`,
    );
    const result = spawnSync(process.execPath, [sandbox.cli, 'test', 'guards.test.js', '--reporter', 'json'], {
      cwd: sandbox.dir,
      encoding: 'utf8',
    });
    const cases = JSON.parse(result.stdout).cases;
    expect(cases.map((c: { verdict: string }) => c.verdict)).toEqual(['error', 'error', 'pass', 'pass']);
    expect(cases[0].message).toContain('false');
    expect(cases[1].message).toContain('critical was not awaited');
    expect(cases[2].report.configHash).not.toBe(cases[3].report.configHash);
  },
);

test(
  'disabled evaluation applies during setup and cleanup too',
  {
    evaluation: false,
    setup: async ({ onCleanup }) => {
      const verify = async () => {
        const { evaluate, syntheticRecord } = await import('../src/evidence.js');
        const record = syntheticRecord({ input: 'x', output: 'ok' });
        const evaluator = {
          evaluate: async () => {
            throw Error('unexpected dispatch');
          },
        };
        await expect(evaluate(record, 'Check', evaluator)).rejects.toThrow('Evaluation is disabled');
      };
      onCleanup(verify);
      await verify();
    },
  },
  () => {},
);
