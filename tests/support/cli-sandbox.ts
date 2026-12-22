import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The repo root, from this file's location, so the helper works whatever directory Vitest starts in.
const repo = fileURLToPath(new URL('../..', import.meta.url));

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  try {
    copyFileSync(join(repo, 'package.json'), join(dir, 'package.json'));
    // A junction needs no extra rights on Windows. Other platforms ignore the type.
    symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'junction');
    const build = spawnSync(
      process.execPath,
      [join(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', join(dir, 'dist')],
      { cwd: repo, encoding: 'utf8' },
    );
    // tsc prints its errors to stdout, so keep both streams in the message.
    if (build.status !== 0) throw new Error(`Sandbox build failed:\n${build.stdout}${build.stderr}`);
  } catch (error) {
    // The caller never gets a sandbox to remove, so a failed build cleans up after itself.
    removeSandboxDir(dir);
    throw error;
  }
  return {
    dir,
    cli: join(dir, 'dist', 'cli.js'),
    remove: () => removeSandboxDir(dir),
  };
}

// Removing the directory removes the link, never the repo's node_modules behind it.
function removeSandboxDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
