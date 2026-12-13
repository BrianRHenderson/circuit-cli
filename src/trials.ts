import { createEnvironment, type Environment } from './core.js';
export interface TrialOutcome { trial: number; verdict: 'pass' | 'fail' | 'error' | 'inconclusive'; error?: string }
export interface TrialReport { trials: TrialOutcome[]; passed: number; failed: number; errors: number; inconclusive: number; passRate: number; minPassRate: number; verdict: 'pass' | 'fail' | 'error' | 'inconclusive' }
/** Each callback receives a new mock registry. Errors and inconclusive trials never disappear into the pass rate. */
export async function runTrials(callback: (environment: Environment, trial: number) => Promise<void> | void, options: { trials: number; minPassRate?: number }): Promise<TrialReport> {
  const { trials, minPassRate = 1 } = options;
  if (!Number.isInteger(trials) || trials < 1 || !Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1) throw new Error('Trials must be a positive integer and minPassRate must be between 0 and 1.');
  const outcomes: TrialOutcome[] = [];
  for (let trial = 1; trial <= trials; trial++) {
    try { await callback(createEnvironment(), trial); outcomes.push({ trial, verdict: 'pass' }); }
    catch (error) {
      const name = error instanceof Error ? error.name : '';
      const verdict = name === 'InconclusiveError' ? 'inconclusive' : name === 'AssertionError' ? 'fail' : 'error';
      outcomes.push({ trial, verdict, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const count = (verdict: TrialOutcome['verdict']) => outcomes.filter(outcome => outcome.verdict === verdict).length;
  const passed = count('pass'), failed = count('fail'), errors = count('error'), inconclusive = count('inconclusive');
  const passRate = passed / trials;
  return { trials: outcomes, passed, failed, errors, inconclusive, passRate, minPassRate, verdict: errors ? 'error' : inconclusive ? 'inconclusive' : passRate >= minPassRate ? 'pass' : 'fail' };
}
