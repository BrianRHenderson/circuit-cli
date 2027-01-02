import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestReport } from '../src/index.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox | undefined;
beforeAll(() => {
  sandbox = createCliSandbox('circuit-list-');
  const write = (name: string, text: string) => writeFileSync(join(sandbox!.dir, name), text);
  write('circuit.config.ts', "export default { redaction: { secrets: ['private-value'] } };");
  write('valid.test.js', "import { test } from './dist/index.js';\ntest('refunds once', () => {});");
  write('budget.config.ts', 'export default { runBudget: { modelCalls: 5 } };');
  write(
    'rows.test.js',
    `import { test } from './dist/index.js';
     test('plain', () => {});
     test.each([{ id: 'ok', v: 1 }, { id: 'bad', v: /x/ }])('row $id', () => {});
     test.each([{ get id() { throw Error('id read'); } }, undefined])('odd $id %#', () => {});`,
  );
  write('broken.test.js', "throw Error('No access with private-value');");
  write(
    'hook.test.js',
    `import { test } from './dist/index.js';
     import { beforeAll, describe } from 'vitest';
     describe('orders', () => { beforeAll(() => { throw Error('No database') }); test('refunds', () => {}); });`,
  );
  write(
    'floating.test.js',
    "import { test } from './dist/index.js';\nPromise.reject(Error('Too late'));\ntest('a', () => {});",
  );
  const matcher = `import { defineMatcher, expect, test } from './dist/index.js';
     const later = (value, ms = 200) => new Promise((resolve) => setTimeout(resolve, ms, value));
     defineMatcher('toFail', {
       check: async (_record, ms) => (ms && (await later(0, ms)), { pass: false, expected: 1, actual: 2, explanation: 'No' }),
     });
     const start = (run) => run(() => 'answer', { input: 'question' });\n`;
  write(
    'awaiting.test.js',
    `${matcher}
     const judge = { evaluate: ({ events }) => later({
       verdict: 'fail', criterion: 'Good', explanation: 'Bad', evidence: [{ eventId: events.at(-1).id }],
       evaluator: { provider: 'local', model: 'judge' },
     }) };
     test('judge', async ({ run }) => { expect(await start(run)).toMeetCriterion('Good', judge); });
     test('judge, awaited', async ({ run }) => { await expect(await start(run)).toMeetCriterion('Good', judge); });
     test('would pass', async ({ run }) => { expect(await start(run)).not.toFail(200); });
     test('twice', async ({ run }) => {
       const r = await start(run);
       expect(r).not.toFail(5);
       expect(r).not.toFail(200);
       await later(0, 50);
     });
     test('in soft', async ({ run, soft }) => { const r = await start(run); await soft(() => { expect(r).toFail(200); }); });
     test('soft', async ({ run, soft }) => { const r = await start(run); soft(() => expect(r).toFail(0)); });
     test('soft, sync', ({ soft }) => { soft(() => { expect(1).toBe(1); }); });
     test('all', async ({ run }) => {
       const r = await start(run);
       await Promise.all([expect(r).not.toFail(5), expect(r).not.toFail(20)]);
     });`,
  );
  write(
    'early.test.js',
    `${matcher}
     test('early', async ({ run }) => { expect(await start(run)).toFail(0); await later(0, 50); });`,
  );
}, 60000);
afterAll(() => sandbox?.remove());

const run = (...args: string[]) => {
  const { dir, cli } = sandbox!;
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  // Windows can give the temp folder two names, so only the last part of its path is compared.
  const short = (text: string) => text.replace(/[^\s"]*circuit-list-[^/]+\//g, '<dir>/');
  // The flags that went to Vitest are named on stderr too.
  const errors = stderr.split('\n').filter((line) => line && !line.startsWith('Passed to Vitest'));
  return { status, stdout: short(stdout), errors: errors.map(short) };
};
const list = (...args: string[]) => run('list', ...args);

test('fixture diagnostics respect suite and test secrets before they reach the reporter', { timeout: 60000 }, () => {
  writeFileSync(
    join(sandbox!.dir, 'redacted.test.js'),
    `import { suiteTest } from './dist/index.js';
     const test = suiteTest({ redaction: { secrets: ['suiteSecret'] } });
     test('fixture', { fixture: { suiteSecret: /x/ } }, () => {});
     test.each([{ localSecret: undefined }], { redaction: { secrets: ['localSecret'] } })('row', () => {});`,
  );
  const { status, stdout } = run('test', 'redacted.test.js', '--reporter', 'json');
  expect(status).toBe(2);
  expect(stdout).not.toMatch(/suiteSecret|localSecret/);
  expect(JSON.parse(stdout).cases).toMatchObject([
    { message: expect.stringContaining('Unsupported evidence at $.[REDACTED]') },
    { message: expect.stringContaining('Unsupported evidence at $.[REDACTED]') },
  ]);
});

test('list says why it has no tests, or not all of them', { timeout: 60000 }, () => {
  const importError = '<dir>/broken.test.js: No access with [REDACTED]';
  const noTests = 'No tests to run. None matched, or all of them are skipped.';
  const both = ['valid.test.js', 'broken.test.js'];

  expect(list('valid.test.js')).toEqual({ status: 0, stdout: '<dir>/valid.test.js > refunds once\n', errors: [] });
  expect(list('valid.test.js', '-t', 'nothing')).toEqual({ status: 2, stdout: '', errors: [noTests] });
  expect(list('broken.test.js')).toEqual({ status: 2, stdout: '', errors: [importError] });
  expect(list(...both)).toEqual({ status: 2, stdout: '<dir>/valid.test.js > refunds once\n', errors: [importError] });

  const json = list(...both, '--reporter', 'json');
  expect(json).toMatchObject({ status: 2, errors: [importError] });
  expect(JSON.parse(json.stdout)).toEqual([{ file: '<dir>/valid.test.js', name: 'refunds once' }]);
});

test('an error outside a test names its file in the report', { timeout: 60000 }, () => {
  const { status, stdout } = run('test', 'broken.test.js', 'hook.test.js', 'floating.test.js', '--reporter', 'json');
  expect(status).toBe(2);
  expect(JSON.parse(stdout).errors.sort()).toEqual([
    '<dir>/broken.test.js: No access with [REDACTED]',
    '<dir>/floating.test.js: Too late',
    '<dir>/hook.test.js: No database',
  ]);
});

test('a run without a test says why, in four different ways', { timeout: 60000 }, () => {
  const write = (name: string, text: string) => writeFileSync(join(sandbox!.dir, name), text);
  const withTest = (code: string) => `import { test } from './dist/index.js';\n${code}`;
  write(
    'misplaced.test.js',
    withTest("test('x', { baselineChecks: { minSamples: 1, maxPassRateDrop: 0 } }, () => {});"),
  );
  write('skipped.test.js', withTest("test.skip('x', () => {});"));
  const errors = (...args: string[]) => {
    const { status, stdout } = run('test', ...args, '--reporter', 'json');
    return { status, errors: (JSON.parse(stdout) as { errors: string[] }).errors };
  };
  const misplaced =
    '<dir>/misplaced.test.js: baselineChecks must be configured at project scope. Move it to circuit.config.ts.';
  expect(errors('misplaced.test.js')).toEqual({ status: 2, errors: [misplaced] });
  const shown = run('test', 'misplaced.test.js');
  expect([shown.status, shown.stdout.trim()]).toEqual([2, 'ERROR ' + misplaced]);
  expect(errors('no-such-file')).toEqual({ status: 2, errors: [expect.stringMatching(/^No tests discovered\. /)] });
  expect(errors('valid.test.js', '-t', 'nothing')).toEqual({ status: 2, errors: ['No tests selected.'] });
  expect(errors('skipped.test.js')).toEqual({ status: 2, errors: ['All selected tests were skipped.'] });
  // The report has another name for this one, and the pattern still matches it.
  write('secret.test.js', withTest("test.skip('keeps sk-hush-12345678', () => {});"));
  expect(errors('secret.test.js', '-t', 'sk-hush-12345678')).toEqual({
    status: 2,
    errors: ['All selected tests were skipped.'],
  });
});

test('a check that nobody awaits is an error, whatever its result would be', { timeout: 60000 }, () => {
  const { status, stdout } = run('test', 'awaiting.test.js', '--reporter', 'json');
  expect(status).toBe(2);
  const { cases } = JSON.parse(stdout) as { cases: { name: string; verdict: string; report: TestReport }[] };
  const lost = (name: string) =>
    `${name} was not awaited, so its result is lost. Await it, and the function that calls it.`;
  expect(cases.map((c) => [c.name, c.verdict, c.verdict === 'error' ? c.report.trials[0]!.error : ''])).toEqual([
    ['judge', 'error', lost('toMeetCriterion')],
    ['judge, awaited', 'fail', ''],
    ['would pass', 'error', lost('toFail')],
    ['twice', 'error', lost('toFail')],
    ['in soft', 'error', lost('toFail')],
    ['soft', 'error', lost('soft')],
    ['soft, sync', 'pass', ''],
    ['all', 'pass', ''],
  ]);
});

test('a matcher that nobody awaits but fails before the test returns gives exit code 2', { timeout: 60000 }, () => {
  const { status, stdout } = run('test', 'early.test.js', '--reporter', 'json');
  expect(status).toBe(2);
  expect(JSON.parse(stdout).errors).toEqual(['<dir>/early.test.js: Expected No Expected 1, observed 2']);
});

test('a -t pattern counts capitals, as Vitest does', { timeout: 60000 }, () => {
  const select = (pattern: string) => {
    const { status, stdout } = run('test', 'valid.test.js', '-t', pattern, '--reporter', 'json');
    return { status, errors: JSON.parse(stdout).errors };
  };
  expect(select('refunds')).toEqual({ status: 0, errors: [] });
  expect(select('REFUNDS')).toEqual({ status: 2, errors: ['No tests selected.'] });
});

test('list works with a run budget, which only a run counts against', { timeout: 60000 }, () => {
  expect(list('valid.test.js', '--circuit-config', 'budget.config.ts')).toEqual({
    status: 0,
    stdout: '<dir>/valid.test.js > refunds once\n',
    errors: [],
  });
});

test('a row that cannot be used fails its own test, and the others run', { timeout: 60000 }, () => {
  const { status, stdout } = run('test', 'rows.test.js', '--reporter', 'json');
  expect(status).toBe(2);
  const { cases } = JSON.parse(stdout) as { cases: { name: string; verdict: string; message: string }[] };
  expect(cases.map((c) => [c.name, c.verdict])).toEqual([
    ['plain', 'pass'],
    ['row ok', 'pass'],
    ['row $id (row 2)', 'error'],
    ['odd $id 0 (row 1)', 'error'],
    ['odd $id 1 (row 2)', 'error'],
  ]);
  expect(cases[2]!.message).toContain("Row 2 can't be used. Unsupported evidence at $.v");
  expect(cases[3]!.message).toContain("Row 1 can't be used.");
  expect(cases[4]!.message).toContain("Row 2 can't be used.");
});
