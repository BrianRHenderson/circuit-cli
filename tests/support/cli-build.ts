import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Below the 60 seconds that the callers' hooks get, so they fail with this file's message.
const waitLimit = 50_000;

/**
 * Compiles Circuit into `dir`, once for all the test files that share it. The first caller builds, and the
 * others wait for its result. Every caller gets the error of a failed build.
 */
export function sharedBuild(repo: string, dir: string): void {
  const result = dir + '.result';
  const deadline = Date.now() + waitLimit;
  while (!existsSync(result)) {
    if (claim(dir)) build(repo, dir, result);
    else if (Date.now() > deadline) throw new Error(`Gave up waiting for the shared build in ${dir}.`);
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  const error = readFileSync(result, 'utf8');
  if (error) throw new Error(error);
}

/** Builds, and leaves the error message in `result`, or an empty file. */
function build(repo: string, dir: string, result: string): void {
  try {
    const error = compile(repo, dir);
    // Renamed into place, so nobody reads a half-written result.
    writeFileSync(result + '.tmp', error);
    renameSync(result + '.tmp', result);
  } catch (error) {
    // Without a result the others would wait in vain. Giving up the claim lets the next one try.
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Creating a directory succeeds for one caller only, also across processes. */
function claim(dir: string): boolean {
  try {
    mkdirSync(dir);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** Returns the error message, or an empty string. */
function compile(repo: string, dir: string): string {
  const build = spawnSync(
    process.execPath,
    [join(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', dir],
    { cwd: repo, encoding: 'utf8' },
  );
  // tsc prints its errors to stdout, so keep both streams in the message.
  return build.status === 0 ? '' : `Sandbox build failed:\n${build.stdout}${build.stderr}${build.error ?? ''}`;
}
