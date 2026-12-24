// Decides which cases of two saved reports can be compared, and sums up only those. Pure: it reads what
// the reports hold, and never runs or loads anything.
import {
  caseFingerprints,
  experimentVariables,
  hasUnnamedJudge,
  partlyRecorded,
  redactedFields,
  runVariables,
  sharedJudges,
  wasJudged,
  workloadOf,
  type ComparedField,
  type ExperimentVariable,
  type Fingerprints,
} from './case-fingerprints.js';
import type { SavedCase, SavedReport, TrialCounts } from './report-reader.js';
import {
  compareCondition,
  runConditions,
  summarizeConditions,
  type ConditionSummary,
  type RunCondition,
} from './run-conditions.js';
import { compareWorkloads, ranToTheEnd } from './workload.js';

export {
  experimentVariables,
  runConditions,
  type ComparedField,
  type ConditionSummary,
  type ExperimentVariable,
  type Fingerprints,
  type RunCondition,
};

/**
 * `matched`: every condition that has to be equal is. `changed`: one is known to differ. `uncertain`: the
 * reports can't tell. `added` and `removed`: only the later or the earlier report has the case.
 *
 * @experimental Can change in a minor release.
 */
export type PairStatus = 'matched' | 'changed' | 'uncertain' | 'added' | 'removed';

/**
 * Why a case isn't matched.
 *
 * @experimental Can change in a minor release.
 */
export type PairingReason =
  /** The ID can change between runs, or two cases of one report have it. Such cases are never paired. */
  | { field: 'id'; problem: 'unstable' | 'duplicate' }
  /** A side's counts give no pass rate from 0 to 1. `parseReport` refuses such a report. */
  | { field: 'counts'; problem: 'invalid' }
  /**
   * `reassigned`: both sides had the same values, but with other inputs or not as often. On `workload`, it's
   * the combination of several fields. `unknown`: a report doesn't say. `redacted`: equal, but only after
   * redaction.
   */
  | { field: ComparedField; problem: 'changed' | 'reassigned' | 'unknown' | 'redacted' }
  /** Only for a condition that `require` names. */
  | { field: RunCondition; problem: 'changed' | 'unknown' };

/** @experimental Can change in a minor release. */
export interface CasePair {
  id: string;
  /** For people. Names are never used to pair cases. */
  name: string;
  status: PairStatus;
  /** Empty for a matched, added or removed case. */
  reasons: PairingReason[];
  /** Declared experiment variables that differ, or that the inputs got in another way. */
  allowed: ExperimentVariable[];
  /**
   * What the reports can't confirm, without stopping a match: fields that neither has for every agent run,
   * a declared variable that one doesn't have, and a rubric, judge or task that no trial reached or named.
   * So is a run condition that a report doesn't have, or a commit with changed files.
   */
  unverified: (ComparedField | RunCondition)[];
  /** Run conditions that are known to differ, and that `require` doesn't name. They can explain a result. */
  noted: RunCondition[];
  /** Absent for an added case, and for one that couldn't be paired and is in the later report. */
  before?: SavedCase;
  after?: SavedCase;
  /** As the reports have them, including the ones that were allowed to differ. */
  fingerprints: { before?: Fingerprints; after?: Fingerprints };
  /** Whether both sides planned the same number of trials. The counts are in `before` and `after`. */
  equalTrials?: boolean;
}

/**
 * One side of the matched cases.
 *
 * @experimental Can change in a minor release.
 */
export interface SideTotals {
  /** The mean of the cases' pass rates, each case with the same weight. Null without matched cases. */
  passRate: number | null;
  /** Sums over all trials, for reference. `passRate` isn't made from them. */
  trials: TrialCounts;
}
/**
 * Over matched cases only.
 *
 * @experimental Can change in a minor release.
 */
export interface PairSummary {
  cases: Record<PairStatus, number>;
  before: SideTotals;
  after: SideTotals;
  /** `after.passRate - before.passRate`, as a fraction. */
  passRateChange: number | null;
  /** Matched cases whose sides planned different numbers of trials. */
  unequalTrials: number;
}
/** @experimental Can change in a minor release. */
export interface ReportPairing {
  pairs: CasePair[];
  summary: PairSummary;
  /** What changed around the cases that both reports have, whether or not they are matched. */
  conditions: Record<RunCondition, ConditionSummary>;
}
/** @experimental Can change in a minor release. */
export interface PairOptions {
  /** What differs between the reports on purpose. `requestedModel` also allows another `modelVersion`. */
  experiment?: readonly ExperimentVariable[];
  /**
   * What else has to be equal, for a stricter comparison. `unchanged` excludes a pair when the field is known
   * to differ, and `verified` also when the reports can't show that it's the same.
   */
  require?: Requirements;
}
/**
 * The input and the workload aren't here, because they always have to be verified.
 *
 * @experimental Can change in a minor release.
 */
export type RequirableField = RunCondition | Exclude<ComparedField, 'input' | 'workload'>;
/** @experimental Can change in a minor release. */
export type Requirements = Readonly<Partial<Record<RequirableField, 'unchanged' | 'verified'>>>;

const requirableFields: readonly string[] = [...runConditions, 'rubric', 'judge', 'task', ...experimentVariables];

/** Checks `require`, because a typo would make a release gate weaker without a word. */
function checkRequirements(required: Requirements, declared: ReadonlySet<string>) {
  for (const [field, level] of Object.entries(required)) {
    if (!requirableFields.includes(field))
      throw Error(`Can't require ${JSON.stringify(field)}. Use ${requirableFields.join(', ')}.`);
    if (level !== undefined && level !== 'unchanged' && level !== 'verified')
      throw Error(`Invalid requirement ${JSON.stringify(level)} for ${field}. Use unchanged or verified.`);
    if (level && declared.has(field))
      throw Error(`${field} can't be required and part of the experiment, where it may change.`);
  }
}

export function checkExperiment(names: readonly string[]): asserts names is readonly ExperimentVariable[] {
  for (const name of names)
    if (!(experimentVariables as readonly string[]).includes(name))
      throw Error(`Unknown experiment variable ${JSON.stringify(name)}. Use ${experimentVariables.join(', ')}.`);
}

function declaredVariables(experiment: readonly ExperimentVariable[] = []): ReadonlySet<string> {
  checkExperiment(experiment);
  // A provider reports the version of the model it was asked for, so one can't change without the other.
  return new Set(experiment.includes('requestedModel') ? [...experiment, 'modelVersion'] : experiment);
}

/**
 * Compares the values that two sides had. A trial that stops early leaves some out, so a value that only
 * one side has is a change when the other side ran to the end, and unknown when it didn't.
 */
function compareValues(
  before: readonly string[],
  after: readonly string[],
  ended: { before: boolean; after: boolean },
) {
  const onlyBefore = before.some((value) => !after.includes(value));
  const onlyAfter = after.some((value) => !before.includes(value));
  if (!onlyBefore && !onlyAfter) return 'same';
  if (!before.length || !after.length) return 'unknown';
  if (onlyBefore && onlyAfter) return 'changed';
  return (onlyBefore ? ended.after : ended.before) ? 'changed' : 'unknown';
}

type Pair = { before: SavedCase; after: SavedCase };

/** What the reports say about one field. `missing`: nothing known differs, but they can't confirm it. */
type FieldResult = 'same' | 'changed' | 'unknown' | 'redacted' | 'missing';

/** Compares one field after another. What it needs from both cases is worked out once. */
function fieldComparer({ before, after }: Pair, fingerprints: { before: Fingerprints; after: Fingerprints }) {
  const ended = { before: ranToTheEnd(before), after: ranToTheEnd(after) };
  const judged = { before: wasJudged(before), after: wasJudged(after) };
  const redacted = new Set<ComparedField>([...redactedFields(before), ...redactedFields(after)]);
  const partly = [partlyRecorded(before), partlyRecorded(after)];
  // A side that judged nothing although it ran to the end has lost its judge. Otherwise it never got there.
  const judgeRemoved = (ended.before && !judged.before) || (ended.after && !judged.after);

  function judging(field: 'rubric' | 'judge'): FieldResult {
    // Without a full trial on both sides, a judge may be there that no trial reached.
    if (!judged.before && !judged.after) return ended.before && ended.after ? 'same' : 'missing';
    if (!judged.before || !judged.after) return judgeRemoved ? 'changed' : 'unknown';
    if (field === 'rubric') return compareValues(fingerprints.before.rubric, fingerprints.after.rubric, ended);
    const judges = sharedJudges(before, after);
    if (!judges.any) return 'same'; // Every requirement changed, which `rubric` says.
    const result = judges.before.length ? compareValues(judges.before, judges.after, ended) : 'unknown';
    return result === 'same' && (hasUnnamedJudge(before) || hasUnnamedJudge(after)) ? 'missing' : result;
  }
  /** The judges' task. What a lost or unreached judge means is said by `rubric` and `judge`. */
  function task(): FieldResult {
    if (!judged.before && !judged.after) return judging('judge');
    if (!judged.before || !judged.after) return 'missing';
    return compareValues(fingerprints.before.task, fingerprints.after.task, ended);
  }
  const workload = compareWorkloads(workloadOf(before), workloadOf(after));
  const sameInputs = fingerprints.before.input.join() === fingerprints.after.input.join();
  function input(): FieldResult {
    const { before: left, after: right } = fingerprints;
    if (!left.input.length && !right.input.length) return 'missing';
    if (!left.workload.length || !right.workload.length) return compareValues(left.input, right.input, ended);
    return sameInputs ? 'same' : workload;
  }
  const special = {
    input,
    // Without the same inputs, `input` says it.
    workload: () => (sameInputs ? workload : 'same'),
    rubric: () => judging('rubric'),
    judge: () => judging('judge'),
    task,
  };
  const isSpecial = (field: ComparedField): field is keyof typeof special => Object.hasOwn(special, field);
  return (field: ComparedField): FieldResult => {
    const [left, right] = [fingerprints.before[field], fingerprints.after[field]];
    const result = isSpecial(field) ? special[field]() : compareValues(left, right, ended);
    if (result !== 'same') return result;
    if (redacted.has(field)) return 'redacted';
    // After redaction, which excludes the pair: a missing value elsewhere in the case can't make up for it.
    const known = (isSpecial(field) || left.length) && !partly.some((fields) => fields.has(field));
    return known ? 'same' : 'missing';
  };
}

/**
 * Finds what the values of each field can't show: that they were used with other inputs. `fields` are the
 * ones that don't differ otherwise, or their own reason says it.
 */
function reassignments({ before, after }: Pair, fields: readonly ExperimentVariable[], declared: ReadonlySet<string>) {
  const [left, right] = [workloadOf(before), workloadOf(after)];
  const reasons: PairingReason[] = [];
  const allowed: ExperimentVariable[] = [];
  const check = (field: ComparedField, together: readonly string[]) => {
    const result = compareWorkloads(left, right, together);
    if (result !== 'same') reasons.push({ field, problem: result === 'changed' ? 'reassigned' : 'unknown' });
  };
  const fixed = fields.filter((field) => !declared.has(field));
  for (const field of fixed) check(field, [field]);
  if (!reasons.length) check('workload', fixed);
  for (const field of fields)
    if (declared.has(field) && compareWorkloads(left, right, [field]) === 'changed') allowed.push(field);
  return { reasons, allowed };
}

/** Sorts the run conditions, and the gaps that the comparison found, by what the caller requires. */
function applyRequirements({ before, after }: Pair, unverified: readonly ComparedField[], required: Requirements) {
  const reasons: PairingReason[] = unverified
    .filter((field) => required[field as RequirableField] === 'verified')
    .map((field) => ({ field, problem: 'unknown' }));
  const noted: RunCondition[] = [];
  const gaps: RunCondition[] = [];
  for (const field of runConditions) {
    const problem = compareCondition(before, after, field);
    if (problem === 'same') continue;
    if (required[field] === 'verified' || (required[field] && problem === 'changed')) reasons.push({ field, problem });
    else (problem === 'changed' ? noted : gaps).push(field);
  }
  return { reasons, noted, gaps };
}

function comparePair({ before, after }: Pair, declared: ReadonlySet<string>, required: Requirements): CasePair {
  const fingerprints = { before: caseFingerprints(before), after: caseFingerprints(after) };
  const compare = fieldComparer({ before, after }, fingerprints);
  const reasons: PairingReason[] = [before, after].every(hasPassRate) ? [] : [{ field: 'counts', problem: 'invalid' }];
  const allowed: ExperimentVariable[] = [];
  const unverified: ComparedField[] = [];
  const unchanged = new Set<ComparedField>();
  for (const field of ['input', 'workload', 'rubric', 'judge', 'task', ...experimentVariables] as const) {
    const result = compare(field);
    if (result === 'same' || result === 'missing') unchanged.add(field);
    if (result === 'same') continue;
    if (declared.has(field)) {
      if (result === 'changed') allowed.push(field as ExperimentVariable);
      else unverified.push(field);
    } else if (result !== 'missing') reasons.push({ field, problem: result });
    // Without the input there is nothing that makes two runs comparable.
    else if (field === 'input') reasons.push({ field, problem: 'unknown' });
    else unverified.push(field);
  }
  if (unchanged.has('input') && unchanged.has('workload')) {
    const moved = reassignments(
      { before, after },
      runVariables.filter((field) => unchanged.has(field)),
      declared,
    );
    reasons.push(...moved.reasons);
    allowed.push(...moved.allowed);
  }
  const {
    noted,
    gaps,
    reasons: stricter,
  } = applyRequirements(
    { before, after },
    // A field with a reason has said it already.
    unverified.filter((field) => !reasons.some((reason) => reason.field === field)),
    required,
  );
  reasons.push(...stricter);
  // A field can lack a value in one run and have been reassigned in others. The reason says more.
  const excluding = new Set<string>(reasons.map(({ field }) => field));
  return {
    id: before.id,
    name: after.name,
    status: !reasons.length
      ? 'matched'
      : reasons.some(({ problem }) => problem === 'changed' || problem === 'reassigned')
        ? 'changed'
        : 'uncertain',
    reasons,
    allowed,
    unverified: [...unverified, ...gaps].filter((field) => !excluding.has(field)),
    noted,
    before,
    after,
    fingerprints,
    equalTrials: before.counts.planned === after.counts.planned,
  };
}

/** A case that has no counterpart, or can't be trusted to have one. */
function single(
  side: 'before' | 'after',
  saved: SavedCase,
  status: PairStatus,
  reasons: PairingReason[] = [],
): CasePair {
  return {
    id: saved.id,
    name: saved.name,
    status,
    reasons,
    allowed: [],
    unverified: [],
    noted: [],
    [side]: saved,
    fingerprints: { [side]: caseFingerprints(saved) },
  };
}

function duplicateIds({ cases }: SavedReport) {
  const seen = new Set<string>();
  return cases.flatMap(({ id }) => (seen.size === seen.add(id).size ? [id] : []));
}

const passRateOf = ({ counts }: SavedCase) => counts.passed / counts.planned;
/** False for counts that can't be, which only a report that wasn't made by `parseReport` has. */
function hasPassRate(saved: SavedCase) {
  const rate = passRateOf(saved);
  return rate >= 0 && rate <= 1;
}

function sideTotals(cases: readonly SavedCase[]): SideTotals {
  const trials: TrialCounts = { planned: 0, passed: 0, failed: 0, errors: 0, inconclusive: 0, missing: 0, blocked: 0 };
  let rates = 0;
  for (const saved of cases) {
    for (const key of Object.keys(trials) as (keyof TrialCounts)[]) trials[key] += saved.counts[key];
    rates += passRateOf(saved);
  }
  return { passRate: cases.length ? rates / cases.length : null, trials };
}

function summarize(pairs: readonly CasePair[]): PairSummary {
  const cases = { matched: 0, changed: 0, uncertain: 0, added: 0, removed: 0 };
  for (const { status } of pairs) cases[status]++;
  const matched = pairs.filter((pair) => pair.status === 'matched');
  const before = sideTotals(matched.map((pair) => pair.before!));
  const after = sideTotals(matched.map((pair) => pair.after!));
  return {
    cases,
    before,
    after,
    passRateChange: before.passRate === null || after.passRate === null ? null : after.passRate - before.passRate,
    unequalTrials: matched.filter((pair) => !pair.equalTrials).length,
  };
}

/**
 * Pairs the cases of two reports by stable ID and says which pairs ran under the same conditions, apart
 * from the declared experiment. `require` makes it stricter. The order is the earlier report's, then what
 * only the later one has.
 *
 * @experimental Can change in a minor release.
 */
export function pairReports(before: SavedReport, after: SavedReport, options: PairOptions = {}): ReportPairing {
  const declared = declaredVariables(options.experiment);
  const required = options.require ?? {};
  checkRequirements(required, declared);
  const duplicates = new Set([...duplicateIds(before), ...duplicateIds(after)]);
  const idProblem = ({ id, idSource }: SavedCase) =>
    idSource !== 'stable' ? 'unstable' : duplicates.has(id) ? 'duplicate' : undefined;
  const counterparts = (report: SavedReport) =>
    new Map(report.cases.filter((saved) => !idProblem(saved)).map((saved) => [saved.id, saved]));
  const [earlier, later] = [counterparts(before), counterparts(after)];
  const alone = (side: 'before' | 'after', saved: SavedCase) => {
    const problem = idProblem(saved);
    return problem
      ? single(side, saved, 'uncertain', [{ field: 'id', problem }])
      : single(side, saved, side === 'before' ? 'removed' : 'added');
  };
  const pairs = [
    ...before.cases.map((saved) => {
      const other = idProblem(saved) ? undefined : later.get(saved.id);
      return other ? comparePair({ before: saved, after: other }, declared, required) : alone('before', saved);
    }),
    ...after.cases.filter((saved) => idProblem(saved) || !earlier.has(saved.id)).map((saved) => alone('after', saved)),
  ];
  return { pairs, summary: summarize(pairs), conditions: summarizeConditions(pairs) };
}
