import type { TestContext } from 'vitest';
import type { CasePath } from '../identity.js';

/**
 * The identity path of a running Vitest test, read from inside the test body.
 * Kept apart from the Vitest runner so test workers never load `vitest/node`.
 */
export function taskPath(task: TestContext['task']): CasePath {
  const suites: string[] = [];
  for (let suite = task.suite; suite && suite !== task.file; suite = suite.suite) suites.unshift(suite.name);
  return { project: task.file.projectName ?? '', file: task.file.filepath, suites, name: task.name };
}
