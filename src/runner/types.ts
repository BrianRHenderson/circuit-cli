import type { Config } from '../config.js';
import type { Registration } from '../identity.js';
import type { TestReport } from '../index.js';

/**
 * Runner-neutral view of one test. Reporting, rerun selection and identity read
 * only this shape, so the engine that discovers and runs tests can be swapped.
 */
export interface RunnerCase {
  /** The engine's own ID. Stable only within one engine version. */
  id: string;
  project: string;
  /** Absolute path of the test file. */
  file: string;
  /** Enclosing suite names, outermost first. */
  suites: string[];
  name: string;
  fullName: string;
  line?: number;
  /** How the test was declared, before any filtering. */
  mode: 'run' | 'only' | 'skip' | 'todo';
  /** Outcome so far; `skipped` also covers tests a filter left out. */
  state: 'pending' | 'passed' | 'failed' | 'skipped';
  errors: { name?: string; message: string }[];
  /** Set when the test was registered through Circuit's `test`. */
  registration?: Registration;
  /** Set once a Circuit test has finished. */
  report?: TestReport;
}

/** Tests the runner discovered or ran, plus errors outside any one test. */
export interface RunnerResult {
  cases: RunnerCase[];
  errors: string[];
}

/** The tests `collect('selected')` found, and the means to run some of them. */
export interface RunnerSelection extends RunnerResult {
  /** Runs exactly these cases. They must come from this selection. */
  runCases(cases: readonly RunnerCase[], listener: RunListener): Promise<void>;
}

/**
 * Where a case ID came from. `vitest` is the engine's own ID, used when the test
 * has no stable one. The value is kept so older reports still parse.
 */
export const ENGINE_ID_SOURCE = 'vitest';

export interface RunListener {
  onRunStart?(): void;
  onRunEnd(result: RunnerResult, interrupted: boolean): Promise<void> | void;
}

export interface RunHandle {
  close(): Promise<void>;
}

/**
 * Discovers and runs tests. The CLI depends on this, never on an engine.
 * Each `collect` and `run` opens engine state that stays open until its handle
 * is closed; `close` closes whatever is still open.
 */
export interface TestRunner {
  /** True when the engine was asked to rerun on file changes. */
  readonly watch: boolean;
  /** The user's test-name filter, if any. */
  readonly namePattern?: string | RegExp;
  /** Discovers the selected tests, which can then be run with `runCases`. */
  collect(scope: 'selected'): Promise<RunnerSelection>;
  /** Discovers every test. `all` ignores file, name and project filters. */
  collect(scope: 'all'): Promise<RunnerResult>;
  /** Runs the selected tests. In watch mode it keeps running until the handle is closed. */
  run(listener: RunListener): Promise<RunHandle>;
  close(): Promise<void>;
}

/** Settings Circuit maps onto whichever engine runs the tests. */
export interface RunnerOptions {
  /** Arguments Circuit did not consume, passed to the engine as-is. */
  args: string[];
  include: string[];
  exclude: string[];
  fileConcurrency?: number;
  isolation: Config['isolation'];
}
