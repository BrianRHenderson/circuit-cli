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

/** Changed or new files anywhere in the repository. Circuit's own evidence folder doesn't count. */
async function isDirty(cwd: string, evidence: string) {
  const path = relative(cwd, evidence);
  const inside = path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
  // `:/` is the whole repository, also from a subfolder.
  const changes = await git(cwd, 'status', '--porcelain', '--', ':/', ...(inside ? [`:(exclude,literal)${path.replaceAll('\\', '/')}`] : []));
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
