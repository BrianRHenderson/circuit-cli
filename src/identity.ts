import { relative } from 'node:path';
import { fingerprint } from './records.js';

/** A case with a stable ID has the same one in its own report. Older reports don't say where the ID is from. */
export function hasInconsistentId(saved: { id: string; idSource?: string; report?: { testId: string } }) {
  return saved.idSource === 'stable' && !!saved.report && saved.report.testId !== saved.id;
}

export interface Registration {
  caseId?: string;
  fixtureHash: string | null;
  /** Missing evidence must stop a selected rerun even when the old report has no hash. */
  judgeRecordUnavailable?: boolean;
  /** Nothing in the file skips it. Vitest gives a test that `-t` left out the same state as a skipped one. */
  runnable?: boolean;
}

/** Where a test sits, independent of the engine that runs it. */
export interface CasePath {
  project: string;
  /** Absolute path of the test file. */
  file: string;
  /** Enclosing suite names, outermost first. */
  suites: string[];
  name: string;
}

/**
 * A test ID that survives reordering and engine upgrades: a hash of where the test sits. `root` is
 * the project's folder, so the ID doesn't depend on where the command runs.
 */
export function stableId({ project, file, suites, name }: CasePath, caseId?: string, root = process.cwd()) {
  return fingerprint([project, relative(root, file).replaceAll('\\', '/'), ...suites, caseId ?? name]);
}
