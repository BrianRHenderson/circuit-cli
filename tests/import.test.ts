import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
beforeAll(() => {
  sandbox = createCliSandbox('circuit-import-');
}, 60_000);
afterAll(() => sandbox?.remove());

test('a script can import circuit-cli and run an agent outside a test run', () => {
  const script = join(sandbox.dir, 'script.mjs');
  writeFileSync(
    script,
    `import { runAgent } from './dist/index.js';
     const record = await runAgent((n) => n + 1, { input: 1 });
     console.log(record.status, record.output);`,
  );
  const result = spawnSync(process.execPath, [script], { cwd: sandbox.dir, encoding: 'utf8' });
  expect(result.stderr).toBe('');
  expect(result.stdout.trim()).toBe('completed 2');
});
