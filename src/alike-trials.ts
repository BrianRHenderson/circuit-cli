// Which trials of one test failed alike, so that the text for people says it once. It changes no result, and
// the report keeps every trial.
import type { Finding } from './matchers.js';
import { readableMismatch, type Mismatch } from './mismatch.js';
import type { Execution } from './records.js';
import { hasMask } from './redaction.js';
import type { TrialOutcome } from './trials.js';
import { savedUnansweredCalls } from './unanswered.js';

const counting = ['toHaveCalledToolTimes', 'toHaveToolCallsAtMost'];
/** The calls that a failed count is about, by the events that it cites. It doesn't say which one is wrong. */
export function countedCalls({ matcher, verdict, evidenceIds }: Finding, records: readonly Execution[]) {
  if (verdict !== 'fail' || !counting.includes(matcher)) return [];
  const cited = new Set(evidenceIds);
  return records.flatMap(({ events }) =>
    events.flatMap((event) => (event.type === 'tool.requested' && cited.has(event.id) ? [event] : [])),
  );
}

const isCut = (mismatch: Mismatch | undefined) =>
  !!mismatch && [mismatch.expected, mismatch.actual].some((side) => 'cut' in side);

/**
 * What a trial's failure is, for a comparison with others. Undefined when it can't be told: only a failed
 * check with all of its values can be the same as another one. Vitest's message alone shortens them, and a
 * mask or a cut value can hide that two failures differ.
 */
function failureOf({ verdict, critical, attempts }: TrialOutcome): string | undefined {
  // What came before a retry belongs to its trial.
  if (verdict !== 'fail' || attempts.length !== 1) return undefined;
  const { error, mismatch, failure: callFailure, unansweredCalls, cleanupErrors, findings, records } = attempts[0]!;
  const failed = findings.filter((finding) => finding.verdict !== 'pass');
  // A mask can take the place of a part that is read here. The comparison has the field as it is, so it sees the mask.
  const difference = readableMismatch(mismatch);
  const isExplained = !!difference || failed.some(({ explanation }) => error?.includes(explanation));
  // A finding of the same matcher has the whole values.
  const isWhole = !isCut(difference) || failed.some(({ matcher }) => matcher === difference?.matcher);
  if (!isExplained || !isWhole || failed.some(({ evaluation }) => evaluation)) return undefined;
  const failure = {
    critical,
    error,
    mismatch,
    cleanupErrors,
    findings: failed.map((finding) => [
      finding.matcher,
      finding.negated,
      finding.verdict,
      finding.explanation,
      finding.expected,
      finding.actual,
      countedCalls(finding, records).map(({ name, input }) => [name, input]),
    ]),
    // Without a reply, the same wrong answer is another failure.
    callFailure,
    unanswered:
      savedUnansweredCalls.parse(unansweredCalls)?.map(({ calls, replies }) => [calls, replies]) ?? unansweredCalls,
    // A test can ask several models.
    runs: records.map(({ mode, provenance }) => [mode, provenance.adapter, provenance.requestedModel]),
  };
  return hasMask(failure) ? undefined : JSON.stringify(failure);
}

/** The trials in order, with those that failed alike together at the place of the first one. Pass redacted ones. */
export function groupTrials(trials: readonly TrialOutcome[]): TrialOutcome[][] {
  const groups: TrialOutcome[][] = [];
  const byFailure = new Map<string, TrialOutcome[]>();
  for (const trial of trials) {
    const failure = failureOf(trial);
    const alike = failure === undefined ? undefined : byFailure.get(failure);
    if (alike) alike.push(trial);
    else {
      const group = [trial];
      groups.push(group);
      if (failure !== undefined) byFailure.set(failure, group);
    }
  }
  return groups;
}
/** "Trial 1", or "Trials 1, 3" for a group. */
export const trialsText = (group: readonly TrialOutcome[]) =>
  (group.length === 1 ? 'Trial ' : 'Trials ') + group.map(({ trial }) => trial).join(', ');
