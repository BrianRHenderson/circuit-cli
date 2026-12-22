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
      if (process.env.SERIAL_REFERENCE) return 'ok';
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
    env: {
      ...process.env, FORCE_COLOR: '0', CIRCUIT_OVERLAP_DIR: dir,
      SERIAL_REFERENCE: args[0] === '--file-concurrency' && args[1] === '1' ? 'yes' : '',
    },
  });
}

test('notes live files that ran at the same time', { timeout: 60000 }, () => {
  // Two workers even on a one-core machine, where Vitest's default would run files in turn.
  const result = circuit('--maxWorkers=2');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Note: live tests in 2 files ran at the same time.');
});

test('distinguishes a serialized reference from a new overlapping baseline', { timeout: 60000 }, () => {
  const reference = circuit('--file-concurrency', '1', '--save-baseline', 'reference');
  expect(reference.status, reference.stderr).toBe(0);
  const compare = ['--maxWorkers=2', '--compare', 'reference'];
  const result = circuit(...compare);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('current run');
  expect(result.stdout).not.toContain('this baseline');
  const both = circuit(...compare, '--save-baseline', 'new');
  expect(both.status, both.stderr).toBe(0);
  expect(both.stdout).toContain('A baseline saved from this run');
  expect(both.stdout).toContain('reference baseline');
  const duplicate = circuit('--maxWorkers=2', '--save-baseline', 'new');
  expect(duplicate.status).toBe(2);
  expect(duplicate.stdout).not.toContain('A baseline saved from this run');
  const bad = join(dir, 'bad.test.js');
  writeFileSync(bad, "throw Error('collection failed')");
  try {
    const skipped = circuit('--maxWorkers=3', '--save-baseline', 'skipped');
    expect(skipped.status).toBe(2);
    expect(skipped.stdout).toContain('Note: live tests');
    expect(skipped.stdout).not.toContain('A baseline saved from this run');
  } finally {
    rmSync(bad);
  }
});
test('any explicit fileConcurrency hides the note', { timeout: 60000 }, () => {
  const result = circuit('--file-concurrency', '2');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('Note: live tests');
});
