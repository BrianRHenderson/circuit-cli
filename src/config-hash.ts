import type { Config } from './config.js';
import { fingerprint } from './records.js';

/**
 * A hash of the settings that change what a test measures or how it is judged. A comparison warns
 * when it differs, so a setting that only picks tests, schedules files, prints or saves stays out.
 * New settings stay out until they are listed here.
 */
export function configHash(config: Config, overrides?: ReadonlySet<string>) {
  const { mode, trials, minPassRate, timeout, trialTimeout, retries, concurrency, strictScripts } = config;
  const { evaluation, budget, testBudget, runBudget, redaction } = config;
  const defaults = fingerprint({ mode, timeout, budget });
  const changed = overrides?.size && (overrides.size > 1 || !overrides.has(defaults));
  return fingerprint({
    mode,
    ...(changed && { executionOverrides: [...overrides].sort() }),
    trials,
    minPassRate,
    timeout,
    ...(trialTimeout !== undefined && { trialTimeout }),
    retries,
    concurrency,
    ...(strictScripts && { strictScripts }),
    evaluation,
    budget,
    testBudget,
    runBudget,
    // Judges see redacted evidence. The secrets themselves stay out of the hash.
    redactionKeys: redaction.keys ?? [],
  });
}
