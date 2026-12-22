// How long one trial may take, and how long Vitest waits for a whole test. A trial covers setup, every
// run, every conversation turn and every judge call, so its limit is separate from `timeout`, which
// covers one execution.
import type { Config } from './config.js';
import { MAX_TIMER_MS } from './internal.js';

/** Long enough for several runs and a slow judge, whose own limit is up to two minutes by default. */
const DEFAULT_TRIAL_MS = 300_000;
/** Lets an execution that hits `timeout` report that, rather than the trial that holds it. */
const EXECUTION_GRACE_MS = 500;
/** What each attempt gets after its trial limit, for `onCleanup` callbacks and saving evidence. */
const CLEANUP_MS = 5000;

type TrialLimits = Pick<Config, 'timeout' | 'trialTimeout'>;
type TestLimits = TrialLimits & Pick<Config, 'trials' | 'concurrency' | 'retries'>;

/** The limit of one trial. The default grows with `timeout`, so it never cuts off an allowed execution. */
export function trialLimit({ timeout, trialTimeout }: TrialLimits) {
  return Math.min(MAX_TIMER_MS, trialTimeout ?? Math.max(DEFAULT_TRIAL_MS, timeout + EXECUTION_GRACE_MS));
}

/** Vitest's limit for a test. Every attempt may use its whole limit, so Vitest never stops a test first. */
export function testLimit(config: TestLimits) {
  const attempts = Math.ceil(config.trials / config.concurrency) * (1 + config.retries);
  return Math.min(MAX_TIMER_MS, (trialLimit(config) + CLEANUP_MS) * attempts + CLEANUP_MS);
}
