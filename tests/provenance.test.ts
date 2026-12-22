import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { projectProvenance } from '../src/provenance.js';
import { createCliSandbox } from './support/cli-sandbox.js';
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
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir, encoding: 'utf8' },
    ).trim();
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
    expect(await read()).toEqual({
      application: '1.2.3',
      gitCommit: git('rev-parse', 'HEAD'),
      gitDirty: false,
      lockHash: null,
    });
    writeFileSync(join(dir, 'prompt.txt'), 'two');
    expect(await read()).toMatchObject({ gitDirty: true });
    git('checkout', '-q', '.');
    // The user's own Git settings don't hide a new file.
    git('config', 'status.showUntrackedFiles', 'no');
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
    // Also next to the project's folder, but not when it holds the project.
    writeFileSync(join(dir, 'other.json'), '{}');
    expect(await projectProvenance(join(dir, 'app'), dir)).toMatchObject({ gitDirty: true });
    rmSync(join(dir, 'other.json'));
    mkdirSync(join(dir, 'ev'));
    writeFileSync(join(dir, 'ev', 'run.json'), '{}');
    expect(await projectProvenance(join(dir, 'app'), join(dir, 'ev'))).toMatchObject({ gitDirty: false });
    rmSync(join(dir, 'ev'), { recursive: true });
    // An evidence folder outside the repository doesn't stop the check.
    expect(await projectProvenance(dir, folder())).toMatchObject({ gitDirty: false });
  });

  test('knows nothing about Git outside a repository, and reads bun.lock', async () => {
    const dir = folder();
    writeFileSync(join(dir, 'bun.lock'), '{}');
    expect(await projectProvenance(dir, join(dir, '.circuit'))).toEqual({
      application: null,
      gitCommit: null,
      lockHash: fingerprint('{}'),
    });
  });
});

test('a record keeps gitDirty, and is valid without it', async () => {
  const dirty = await runAgent(() => 'ok', { input: null, metadata: { gitDirty: true } });
  expect(validateExecution(JSON.parse(JSON.stringify(dirty))).provenance.gitDirty).toBe(true);
  const unknown = await runAgent(() => 'ok', { input: null });
  expect(validateExecution(unknown).provenance).not.toHaveProperty('gitDirty');
});

test('a watch rerun reads the state of the files again', async () => {
  const sandbox = createCliSandbox('circuit-watch-');
  const { dir, cli } = sandbox;
  const report = join(dir, 'reports', 'run.json');
  const source =
    "import { test } from './dist/index.js'; test('watched', async ({ run }) => { await run(() => 'ok', { input: null }); });\n";
  writeFileSync(join(dir, 'watched.test.js'), source);
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ndist\nreports\n');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir },
    );
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  const child = spawn(
    process.execPath,
    [cli, 'test', 'watched.test.js', '--watch', '--reporter', 'json', '--outputFile', report],
    { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'] },
  );
  const exited = new Promise((done) => child.once('exit', done));
  const dirty = () => {
    if (!existsSync(report)) return undefined;
    try {
      return JSON.parse(readFileSync(report, 'utf8')).cases[0].report.trials[0].attempts[0].records[0].provenance
        .gitDirty;
    } catch {
      return undefined; // Read while the CLI was writing it.
    }
  };
  try {
    await vi.waitFor(() => expect(dirty()).toBe(false), { timeout: 20000, interval: 100 });
    writeFileSync(join(dir, 'watched.test.js'), source + '// edited\n');
    await vi.waitFor(() => expect(dirty()).toBe(true), { timeout: 20000, interval: 100 });
  } finally {
    child.stdin.write('q\n');
    setTimeout(() => child.kill(), 5000).unref();
    await exited;
    sandbox.remove();
  }
}, 60000);
