import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { sharedBuild } from './support/cli-build.js';

// An empty directory in place of the repo, so the build fails at once: it has no compiler.
let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'circuit-no-compiler-'));
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

test('every caller gets the error of a failed build', () => {
  for (let i = 0; i < 2; i++) expect(() => sharedBuild(repo, join(repo, 'build'))).toThrow(/^Sandbox build failed:/);
});

test('when the result cannot be saved, every caller gets that error instead of waiting', () => {
  mkdirSync(join(repo, 'build.result.tmp'));
  for (let i = 0; i < 2; i++) expect(() => sharedBuild(repo, join(repo, 'build'))).toThrow(/EISDIR|EPERM|EACCES/);
});
