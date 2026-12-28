import { AsyncLocalStorage } from 'node:async_hooks';
import type { Evaluator } from './evaluation.js';
import type { Finding } from './matchers.js';
import type { Redaction } from './redaction.js';

export interface AssertionScope {
  findings: Finding[];
  /**
   * The matchers and `soft` checks that haven't finished. One left when the test function returns
   * wasn't awaited. One object per call, because a test can use a matcher twice.
   */
  running?: Set<{ name: string }>;
  redaction?: Redaction;
  evaluator?: Evaluator;
  /** Aborts when the trial ends. Passed to evaluators, so a slow judge stops with its trial. */
  signal?: AbortSignal;
  /** The test's `task` option, passed to evaluators in their brief. */
  task?: string;
  evaluationEnabled?: boolean;
  runBudget?: import('./controllers.js').Environment['runBudget'];
}
export const assertionScope = new AsyncLocalStorage<AssertionScope>();
