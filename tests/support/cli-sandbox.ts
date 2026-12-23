import { copyFileSync, cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inject } from 'vitest';
import { sharedBuild } from './cli-build.js';

// The repo root, from this file's location, so the helper works whatever directory Vitest starts in.
const repo = fileURLToPath(new URL('../..', import.meta.url));

/** A throwaway project with its own copy of Circuit's build, for tests that run the CLI on generated test files. */
export interface CliSandbox {
  /** The project root. Run the CLI with this as its working directory. */
  dir: string;
  /** The built CLI entry point inside the sandbox. */
  cli: string;
  remove(): void;
}

/**
 * Copies the run's shared build of Circuit into a new directory under the OS temp folder, and links the
 * repo's node_modules into it.
 * Generated test files live there, never in the repo, so a run that is interrupted before cleanup can't
 * leave intentionally failing fixtures where the repo's own Vitest run would collect them.
 */
export function createCliSandbox(prefix: string): CliSandbox {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  try {
    copyFileSync(join(repo, 'package.json'), join(dir, 'package.json'));
    // A junction needs no extra rights on Windows. Other platforms ignore the type.
    symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), 'junction');
    const build = inject('cliBuildDir');
    sharedBuild(repo, build);
    // A copy, because Node resolves packages from where a file really is, and that must be the sandbox.
    cpSync(build, join(dir, 'dist'), { recursive: true });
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
