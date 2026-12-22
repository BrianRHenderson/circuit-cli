import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { projectProvenance } from '../src/provenance.js';
import { fingerprint, runAgent, validateExecution } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function folder() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'circuit-provenance-')));
  dirs.push(dir);
  return dir;
}
/** A repository with one commit. */
function repository() {
  const dir = folder();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'app'));
  writeFileSync(join(dir, 'prompt.txt'), 'one');
  writeFileSync(join(dir, 'app', 'package.json'), '{"version":"1.2.3"}');
  git('add', '.');
  git('commit', '-qm', 'first');
  return { dir, git };
}

describe('projectProvenance', () => {
  test('marks edits and new files, anywhere in the repository', async () => {
    const { dir, git } = repository();
    const app = join(dir, 'app');
    const read = () => projectProvenance(app, join(app, '.circuit'));
    expect(await read()).toEqual({ application: '1.2.3', gitCommit: git('rev-parse', 'HEAD'), gitDirty: false, lockHash: null });
    writeFileSync(join(dir, 'prompt.txt'), 'two');
    expect(await read()).toMatchObject({ gitDirty: true });
    git('checkout', '-q', '.');
    writeFileSync(join(app, 'new.txt'), '');
    expect(await read()).toMatchObject({ gitDirty: true });
  });

  test("leaves out Circuit's own evidence", async () => {
    const { dir } = repository();
    for (const name of ['.circuit', 'saved [1]']) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'run.json'), '{}');
      expect(await projectProvenance(dir, join(dir, name))).toMatchObject({ gitDirty: false });
      rmSync(join(dir, name), { recursive: true });
    }
    // An evidence folder outside the repository doesn't stop the check.
    expect(await projectProvenance(dir, folder())).toMatchObject({ gitDirty: false });
  });

  test('knows nothing about Git outside a repository, and reads bun.lock', async () => {
    const dir = folder();
    writeFileSync(join(dir, 'bun.lock'), '{}');
    expect(await projectProvenance(dir, join(dir, '.circuit'))).toEqual({ application: null, gitCommit: null, lockHash: fingerprint('{}') });
  });
});

test('a record keeps gitDirty, and is valid without it', async () => {
  const dirty = await runAgent(() => 'ok', { input: null, metadata: { gitDirty: true } });
  expect(validateExecution(JSON.parse(JSON.stringify(dirty))).provenance.gitDirty).toBe(true);
  const unknown = await runAgent(() => 'ok', { input: null });
  expect(validateExecution(unknown).provenance).not.toHaveProperty('gitDirty');
});
