import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox | undefined;
let dir: string, cli: string;

// Each file's live call waits until the other file's call has started, so the two always overlap
// when files run in parallel, however slowly the workers start.
const fixture = (me: string, other: string) => `
  import { existsSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { test, defineModelCall } from './dist/index.js';
  const marker = (name) => join(process.env.CIRCUIT_OVERLAP_DIR, name);
  const unit = defineModelCall({
    name: '${me}',
    call: async () => {
      writeFileSync(marker('${me}'), '');
      const deadline = Date.now() + 10000;
      while (!existsSync(marker('${other}')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 50));
      return 'ok';
    },
  });
  test('${me}', { mode: 'live', timeout: 20000 }, async ({ run }) => {
    await run(unit, { input: null });
  });
`;

beforeAll(() => {
  sandbox = createCliSandbox('circuit-overlap-');
  ({ dir, cli } = sandbox);
  writeFileSync(join(dir, 'a.test.js'), fixture('a', 'b'));
  writeFileSync(join(dir, 'b.test.js'), fixture('b', 'a'));
}, 60000);
afterAll(() => sandbox?.remove());

function circuit(...args: string[]) {
  for (const name of ['a', 'b']) rmSync(join(dir, name), { force: true });
  return spawnSync(process.execPath, [cli, 'test', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0', CIRCUIT_OVERLAP_DIR: dir },
  });
}

test('notes live files that ran at the same time', { timeout: 60000 }, () => {
  // Two workers even on a one-core machine, where Vitest's default would run files in turn.
  const result = circuit('--maxWorkers=2');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Note: live tests in 2 files ran at the same time.');
});

test('any explicit fileConcurrency hides the note', { timeout: 60000 }, () => {
  const result = circuit('--file-concurrency', '2');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('Note: live tests');
});
