import { relative } from 'node:path';
import { fingerprint } from './records.js';

export interface Registration {
  caseId?: string;
  fixtureHash: string | null;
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

/** A test ID that survives reordering and engine upgrades: a hash of where the test sits. */
export function stableId({ project, file, suites, name }: CasePath, caseId?: string) {
  return fingerprint([project, relative(process.cwd(), file).replaceAll('\\', '/'), ...suites, caseId ?? name]);
}
