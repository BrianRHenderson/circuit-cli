import type { TaskMeta, TestContext } from 'vitest';
import type { CasePath, Registration } from '../identity.js';
import type { TestReport } from '../index.js';

/**
 * What Circuit stores in a Vitest test's meta. It is typed here rather than by
 * augmenting Vitest's `TaskMeta`, so the published types don't change for consumers.
 */
export type CircuitMeta = TaskMeta & {
  /** Set when the test is registered, for stable IDs and rerun. */
  circuitRegistration?: Registration;
  /** Set when the test finishes. */
  circuit?: TestReport;
};

/** The meta for a test Circuit registers. */
export function registrationMeta(registration: Registration): TaskMeta {
  const meta: CircuitMeta = { circuitRegistration: registration };
  return meta;
}

/** Reads Circuit's fields from a test's meta. */
export function readCircuitMeta(meta: TaskMeta): CircuitMeta {
  return meta as CircuitMeta;
}

/**
 * The identity path of a running Vitest test, read from inside the test body.
 * Kept apart from the Vitest runner so test workers never load `vitest/node`.
 */
export function taskPath(task: TestContext['task']): CasePath {
  const suites: string[] = [];
  for (let suite = task.suite; suite && suite !== task.file; suite = suite.suite) suites.unshift(suite.name);
  return { project: task.file.projectName ?? '', file: task.file.filepath, suites, name: task.name };
}
