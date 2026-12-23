// Whether the parts of a saved case agree. What would give a wrong score is refused, and a verdict that
// its own evidence doesn't explain is reported. Part of `circuit-cli/report`, so nothing here may load Vitest.
import { hasInconsistentId } from './identity.js';
import type { Verdict } from './matchers.js';
import type { SavedTrial, TrialCounts } from './report-reader.js';
import type { ENGINE_ID_SOURCE } from './runner/types.js';

/** Two parts of a case that contradict each other, although either of them can be right. */
export interface Disagreement {
  /** The verdict that isn't explained, such as `cases.0.verdict`. */
  path: string;
  message: string;
}

/** What the checks read of a case, as the file has it. */
interface CaseParts {
  id: string;
  idSource?: 'stable' | typeof ENGINE_ID_SOURCE;
  verdict: Verdict | 'skip';
  message: string;
  report?: {
    testId: string;
    planned: number;
    minPassRate?: number;
    verdict?: Verdict;
    trials: readonly { trial: number; verdict?: Verdict }[];
  };
}

/** Refuses a case whose identity or trial numbers can't be right. `where` is the case's path. */
export function checkCase(saved: CaseParts, trials: readonly SavedTrial[], where: string) {
  const { id, report } = saved;
  const refuse = (path: string, problem: string): never => {
    throw Error(`Invalid report: ${where}.${path} ${problem}, in case ${id}`);
  };
  if (!report) return;
  if (hasInconsistentId(saved)) refuse('report.testId', "differs from the case's stable ID");
  if (report.planned < 1) refuse('report.planned', 'must be at least 1');
  const seen = new Set<number>();
  for (const [index, { trial, attempts }] of trials.entries()) {
    const path = `report.trials.${index}`;
    if (trial > report.planned) refuse(`${path}.trial`, `is ${trial}, but ${report.planned} were planned`);
    if (seen.has(trial)) refuse(`${path}.trial`, `repeats trial ${trial}`);
    seen.add(trial);
    for (const [a, attempt] of attempts.entries())
      for (const [r, record] of attempt.records.entries()) {
        // A test can add a record that it made outside `run`. That one names another test.
        if (record.testId !== report.testId) continue;
        const recordPath = `${path}.attempts.${a}.records.${r}`;
        if (record.trialId !== attempt.trialId) refuse(`${recordPath}.trialId`, "differs from its attempt's trialId");
        if (record.trial !== trial) refuse(`${recordPath}.trial`, `is ${record.trial}, but it is in trial ${trial}`);
      }
  }
}

const severity = { pass: 0, inconclusive: 1, fail: 2, error: 3 };

/** Why the pass rate can't have led to a pass or a fail. Reports without `minPassRate` leave the rate open. */
function unexplainedByRate(verdict: 'pass' | 'fail', minPassRate: number | undefined, counts: TrialCounts) {
  const { planned, passed, failed, inconclusive } = counts;
  if (verdict === 'fail' && !failed) return 'no trial failed';
  if (minPassRate === undefined) return undefined;
  if (verdict === 'pass')
    return passed / planned < minPassRate
      ? `${passed} of ${planned} trials passed, which is below minPassRate ${minPassRate}`
      : undefined;
  // An undecided trial could still pass, so it doesn't count against the rate.
  return (passed + inconclusive) / planned >= minPassRate
    ? `the failed trials leave minPassRate ${minPassRate} within reach`
    : undefined;
}

/** Why the trials can't have led to `verdict`, or undefined when they can. Uses only what every version does. */
function unexplainedByTrials(
  verdict: Verdict,
  minPassRate: number | undefined,
  trials: readonly SavedTrial[],
  counts: TrialCounts,
) {
  // An error or a missing trial always decides the verdict, and then a critical violation does.
  const incomplete = counts.errors + counts.missing > 0;
  if (verdict === 'error') return incomplete ? undefined : 'every trial has an outcome without an error';
  if (incomplete) return 'some trials have an error or no outcome';
  if (trials.some((trial) => trial.critical))
    return verdict === 'fail' ? undefined : 'a trial has a critical violation';
  if (verdict !== 'inconclusive') return unexplainedByRate(verdict, minPassRate, counts);
  // An undecided critical criterion keeps the test inconclusive, even when the test caught it.
  const undecided = trials.some((trial) =>
    trial.attempts.at(-1)!.findings.some((finding) => finding.critical && finding.verdict === 'inconclusive'),
  );
  return counts.inconclusive || undecided ? undefined : 'no trial is undecided';
}

/**
 * The verdicts of a case that nothing in the report explains. A failure outside the trials, such as in an
 * `afterEach` hook, makes the case worse than its report, and then the case's message says why.
 */
export function findDisagreements(
  { verdict, message, report }: CaseParts,
  trials: readonly SavedTrial[],
  counts: TrialCounts,
  where: string,
): Disagreement[] {
  if (!report) return [];
  const found: Disagreement[] = [];
  const add = (path: string, message: string) => found.push({ path: `${where}.${path}`, message });
  // A test can skip itself after its first trial.
  if (report.verdict !== undefined && verdict !== 'skip' && verdict !== report.verdict) {
    const worse = severity[verdict] > severity[report.verdict];
    // A message can't explain a case that is better than its report.
    if (!worse || !message)
      add(
        'verdict',
        `The case is ${verdict}, but its report is ${report.verdict}${worse ? ' and no message says why' : ''}.`,
      );
  }
  // Without the report's own verdict, a message can still explain a case that is worse than its trials.
  const [path, stated] =
    report.verdict !== undefined ? (['report.verdict', report.verdict] as const) : (['verdict', verdict] as const);
  const explained = report.verdict === undefined && stated !== 'pass' && !!message;
  const reason =
    stated === 'skip' || explained ? undefined : unexplainedByTrials(stated, report.minPassRate, trials, counts);
  if (reason) add(path, `The verdict is ${stated}, but ${reason}.`);
  for (const [index, { verdict: stated }] of report.trials.entries()) {
    const last = trials[index]!.verdict;
    if (stated !== undefined && stated !== last)
      add(`report.trials.${index}.verdict`, `The trial is ${stated}, but its last attempt is ${last}.`);
  }
  return found;
}
