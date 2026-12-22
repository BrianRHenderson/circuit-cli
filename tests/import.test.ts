import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test as vitestTest } from 'vitest';
import { test } from '../src/index.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
beforeAll(() => {
  sandbox = createCliSandbox('circuit-import-');
}, 60_000);
afterAll(() => sandbox?.remove());

vitestTest('a script can import circuit-cli and run an agent outside a test run', () => {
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

// The native fixtures are created on first use, which may be inside a describe block.
describe('native fixtures', () => {
  test.for([1, 2])('test.for runs row %i', async (row, { run }) => {
    expect((await run((n: number) => n * 2, { input: row })).output).toBe(row * 2);
  });
  const extended = test.extend<{ greeting: string }>({ greeting: 'hello' });
  extended('test.extend keeps the Circuit fixtures', async ({ greeting, run }) => {
    expect((await run((text: string) => text.toUpperCase(), { input: greeting })).output).toBe('HELLO');
  });
});
