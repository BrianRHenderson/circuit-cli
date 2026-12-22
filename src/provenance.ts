// What a run knows about the code it tested: the project's version, commit and dependencies.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { fingerprint, type Metadata } from './records.js';

const lockFiles = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock'];

/** Git's answer, or null when there is no Git, no repository or no commit yet. */
async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await promisify(execFile)('git', args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * The evidence folder's path from the top of the repository, given `cwd`'s own as Git prints it.
 * Undefined when it is outside the repository, or holds the project itself. Comparing absolute paths
 * instead would fail where one folder has two names, such as a short one on Windows.
 */
function evidenceInRepository(prefix: string, cwd: string, evidence: string) {
  const fromProject = relative(cwd, evidence).replaceAll(sep, '/');
  const isParent = fromProject.split('/').every((part) => part === '' || part === '..');
  if (isParent || isAbsolute(fromProject)) return undefined;
  const path = posix.join(prefix, fromProject);
  return path.startsWith('../') ? undefined : path;
}

/** Changed or new files anywhere in the repository. Circuit's own evidence folder doesn't count. */
async function isDirty(cwd: string, evidence: string) {
  const prefix = await git(cwd, 'rev-parse', '--show-prefix');
  if (prefix === null) return undefined;
  const own = evidenceInRepository(prefix, cwd, evidence);
  const exclude = own ? [`:(top,exclude,literal)${own}`] : [];
  // The option wins over the user's own status.showUntrackedFiles. `:/` is the whole repository.
  const changes = await git(cwd, 'status', '--porcelain', '--untracked-files=normal', '--', ':/', ...exclude);
  return changes === null ? undefined : changes !== '';
}

export async function projectProvenance(cwd: string, evidence: string): Promise<Partial<Metadata>> {
  const manifest = join(cwd, 'package.json');
  const lock = lockFiles.map((name) => join(cwd, name)).find((path) => existsSync(path));
  const [gitCommit, gitDirty] = await Promise.all([git(cwd, 'rev-parse', 'HEAD'), isDirty(cwd, evidence)]);
  return {
    application: existsSync(manifest) ? (JSON.parse(await readFile(manifest, 'utf8')).version ?? null) : null,
    gitCommit,
    ...(gitDirty === undefined ? {} : { gitDirty }),
    lockHash: lock ? fingerprint(await readFile(lock, 'utf8')) : null,
  };
}
