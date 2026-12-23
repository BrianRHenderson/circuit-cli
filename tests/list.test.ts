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
  write(
    'awaiting.test.js',
    `import { defineMatcher, expect, test } from './dist/index.js';
     const later = (value) => new Promise((resolve) => setTimeout(resolve, 200, value));
     const judge = { evaluate: () => later({ verdict: 'fail', criterion: 'Good', explanation: '', evidence: [] }) };
     defineMatcher('toFailLater', { check: () => later({ pass: false, expected: 1, actual: 2, explanation: 'No' }) });
     const start = (run) => run(() => 'answer', { input: 'question' });
     test('judge', async ({ run }) => { expect(await start(run)).toMeetCriterion('Good', judge); });
     test('custom', async ({ run }) => { expect(await start(run)).toFailLater(); });
     test('soft', async ({ run, soft }) => { const r = await start(run); await soft(() => { expect(r).toFailLater(); }); });
     test('awaited', async ({ run }) => { await expect(await start(run)).toFailLater(); });
     test('not', async ({ run }) => { await expect(await start(run)).not.toFailLater(); });`,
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
  const { status, stdout } = run('test', 'hook.test.js', 'floating.test.js', '--reporter', 'json');
  expect(status).toBe(2);
  expect(JSON.parse(stdout).errors.sort()).toEqual([
    '<dir>/floating.test.js: Too late',
    '<dir>/hook.test.js: No database',
  ]);
});

test('a matcher that nobody awaits is an error, whatever its result would be', { timeout: 60000 }, () => {
  const { status, stdout } = run('test', 'awaiting.test.js', '--reporter', 'json');
  expect(status).toBe(2);
  const { cases } = JSON.parse(stdout) as { cases: { name: string; verdict: string; report: TestReport }[] };
  const lost = (matcher: string) =>
    `${matcher} was not awaited, so its result is lost. Write await expect(…).${matcher}(…).`;
  expect(cases.map((c) => [c.name, c.verdict, c.verdict === 'error' ? c.report.trials[0]!.error : ''])).toEqual([
    ['judge', 'error', lost('toMeetCriterion')],
    ['custom', 'error', lost('toFailLater')],
    ['soft', 'error', lost('toFailLater')],
    ['awaited', 'fail', ''],
    ['not', 'pass', ''],
  ]);
});

test('a -t pattern counts capitals, as Vitest does', { timeout: 60000 }, () => {
  const select = (pattern: string) => {
    const { status, stdout } = run('test', 'valid.test.js', '-t', pattern, '--reporter', 'json');
    return { status, errors: JSON.parse(stdout).errors };
  };
  expect(select('refunds')).toEqual({ status: 0, errors: [] });
  expect(select('REFUNDS')).toEqual({ status: 2, errors: ['No tests selected.'] });
});
