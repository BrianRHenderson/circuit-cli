import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** A throwaway project with its own build of Circuit, for tests that run the CLI on generated test files. */
export interface CliSandbox {
  /** The project root. Run the CLI with this as its working directory. */
  dir: string;
  /** The built CLI entry point inside the sandbox. */
  cli: string;
  remove(): void;
}

/**
 * Builds Circuit into a new directory under the OS temp folder and links the repo's node_modules into it.
 * Generated test files live there, never in the repo, so a run that is interrupted before cleanup can't
 * leave intentionally failing fixtures where the repo's own Vitest run would collect them.
 */
export function createCliSandbox(prefix: string): CliSandbox {
  const repo = process.cwd();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  copyFileSync(join(repo, 'package.json'), join(dir, 'package.json'));
  // A junction needs no extra rights on Windows. Other platforms ignore the type.
  symlinkSync(resolve(repo, 'node_modules'), join(dir, 'node_modules'), 'junction');
  execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', join(dir, 'dist')], { cwd: repo });
  return {
    dir,
    cli: join(dir, 'dist', 'cli.js'),
    // Removing the directory removes the link, never the repo's node_modules behind it.
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
