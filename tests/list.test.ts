import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
