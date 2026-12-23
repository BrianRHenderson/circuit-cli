import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    /** Where the test files of this run share one build of Circuit. The first file that needs it makes it. */
    cliBuildDir: string;
  }
}

/** Vitest global setup. It only picks the directory, so a run without CLI tests doesn't wait for a build. */
export default function setup(project: TestProject): () => void {
  const root = mkdtempSync(join(tmpdir(), 'circuit-build-'));
  let run = 0;
  const provide = () => project.provide('cliBuildDir', join(root, String(run++)));
  provide();
  // In watch mode the source may have changed, so each rerun gets a new build.
  project.onTestsRerun(provide);
  return () => rmSync(root, { recursive: true, force: true });
}
