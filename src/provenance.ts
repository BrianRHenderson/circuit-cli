// What a run knows about the code it tested: the project's version, commit and dependencies.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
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

/** The path from `folder` to `path`, or undefined when `path` isn't below it. */
function below(folder: string, path: string) {
  const found = relative(folder, path);
  return found === '' || found === '..' || found.startsWith('..' + sep) || isAbsolute(found) ? undefined : found;
}

/** Changed or new files anywhere in the repository. Circuit's own evidence folder doesn't count. */
async function isDirty(cwd: string, evidence: string) {
  const top = await git(cwd, 'rev-parse', '--show-toplevel');
  if (!top) return undefined;
  // A folder that holds the project itself can't be left out.
  const own = evidence === cwd || below(evidence, cwd) ? undefined : below(top, evidence);
  const exclude = own ? [`:(top,exclude,literal)${own.replaceAll('\\', '/')}`] : [];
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
