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
}, 60000);
afterAll(() => sandbox?.remove());

const list = (...args: string[]) => {
  const { dir, cli } = sandbox!;
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'list', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  // The flags that went to Vitest are named on stderr too.
  return { status, stdout, errors: stderr.split('\n').filter((line) => line && !line.startsWith('Passed to Vitest')) };
};

test('list says why it has no tests, or not all of them', { timeout: 60000 }, () => {
  const file = join(sandbox!.dir, 'valid.test.js');
  const importError = join(sandbox!.dir, 'broken.test.js') + ': No access with [REDACTED]';
  const both = ['valid.test.js', 'broken.test.js'];

  expect(list('valid.test.js')).toEqual({ status: 0, stdout: file + ' > refunds once\n', errors: [] });
  expect(list('valid.test.js', '-t', 'nothing')).toEqual({ status: 2, stdout: '', errors: ['No tests selected.'] });
  expect(list('broken.test.js')).toEqual({ status: 2, stdout: '', errors: [importError] });
  expect(list(...both)).toEqual({ status: 2, stdout: file + ' > refunds once\n', errors: [importError] });

  const json = list(...both, '--reporter', 'json');
  expect(json).toMatchObject({ status: 2, errors: [importError] });
  expect(JSON.parse(json.stdout)).toEqual([{ file, name: 'refunds once' }]);
});
