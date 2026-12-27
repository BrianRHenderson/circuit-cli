// What a saved case shows about the conditions it ran under. report-pairing.ts decides what they mean.
import type { Finding } from './matchers.js';
import { fingerprint, type Execution } from './records.js';
import { hasMask } from './redaction.js';
import type { SavedCase } from './report-reader.js';
import { conditionValues, type ConditionValues } from './run-conditions.js';
import { trialRuns, workloadFingerprints } from './workload.js';

/**
 * The conditions that a caller can declare as the thing being tested.
 *
 * @experimental Can change in a minor release.
 */
export const experimentVariables = [
  'fixture',
  'mode',
  'adapter',
  'agentHash',
  'promptHash',
  'requestedModel',
  'modelVersion',
  'sampling',
  'tools',
  'toolDefinitions',
  'seed',
] as const;
/** @experimental Can change in a minor release. */
export type ExperimentVariable = (typeof experimentVariables)[number];
/** Everything that is compared. A pair with another `input`, `workload`, `rubric`, `judge` or judge's `task`
 * is never comparable. The workload is how often the inputs were run, and in which order.
 *
 * @experimental Can change in a minor release.
 */
export type ComparedField = 'input' | 'workload' | 'rubric' | 'judge' | 'task' | ExperimentVariable;

/**
 * The distinct values a case had for each field, sorted. Names such as a model are as recorded, and the
 * rest are hashes. Empty when the report doesn't say. `workload` has each sequence of inputs that a trial ran:
 * the share of the trials, such as `2/3`, and a hash. `commit` ends with `+changes` when files differed from
 * it, and with `+unknown` when the report doesn't say.
 *
 * @experimental Can change in a minor release.
 */
export type Fingerprints = Readonly<Record<ComparedField, readonly string[]>> & ConditionValues;

const distinct = (values: Iterable<string>) => [...new Set(values)].sort();

/** The values of one field over all records, without the records that don't have it. */
function valuesOf(records: readonly Execution[], read: (record: Execution) => unknown) {
  return distinct(
    records
      .map(read)
      .map(conditionValue)
      .filter((value) => value !== null),
  );
}

const conditionValue = (value: unknown) =>
  value === null || value === undefined ? null : typeof value === 'object' ? fingerprint(value) : String(value);

/** The variables that belong to one agent run. The fixture is the whole test's. */
export const runVariables = experimentVariables.filter((field) => field !== 'fixture');

/** What each trial ran, with the conditions of each run. */
export const workloadOf = (saved: SavedCase) =>
  trialRuns(saved, (record) =>
    Object.fromEntries(
      runVariables.map((field) => [field, field === 'mode' ? record.mode : conditionValue(record.provenance[field])]),
    ),
  );

type JudgedFinding = Finding & { evaluation: NonNullable<Finding['evaluation']> };
export const isJudged = (finding: Finding): finding is JudgedFinding => finding.evaluation !== undefined;

const attemptsOf = (saved: SavedCase) => saved.trials.flatMap((trial) => trial.attempts);
const recordsOf = (saved: SavedCase) => attemptsOf(saved).flatMap((attempt) => attempt.records);
const judgedFindings = (saved: SavedCase) => attemptsOf(saved).flatMap((attempt) => attempt.findings.filter(isJudged));

/** What a judge was asked: the requirement, and which answer passes. */
export const rubricOf = ({ expected, negated, evaluation }: JudgedFinding) =>
  fingerprint([expected ?? null, negated, evaluation.criterion]);

/**
 * Who judged, or undefined when the run budget stopped the call. Only some verdicts are appealed, so an
 * appealed one counts as its first evaluator's. The judge's hash covers the appeals judge.
 */
function evaluatorOf({ evaluation }: JudgedFinding) {
  const { appeal, evaluator } = evaluation;
  const first = appeal && 'original' in appeal ? appeal.original.evaluator : evaluator;
  return first.provider === 'circuit' && first.model === 'budget' ? undefined : first;
}

/** The tasks that the judges got, as hashes. A test without a task is `none`, unlike a report that doesn't say. */
const tasksOf = (findings: readonly JudgedFinding[]) =>
  distinct(
    findings.flatMap(({ evaluation: { taskFingerprint } }) =>
      taskFingerprint ? [taskFingerprint.hash ?? 'none'] : [],
    ),
  );

/** Every judge of a case, with the requirement it judged. */
const judgesOf = (findings: readonly JudgedFinding[]) =>
  distinct(
    findings.flatMap((finding) => {
      const evaluator = evaluatorOf(finding);
      const { judge } = finding.evaluation;
      return evaluator ? [fingerprint([rubricOf(finding), evaluator, judge ?? null])] : [];
    }),
  );

/**
 * The judges of two cases, for the requirements that both have. A judge's hash also covers the
 * requirement, so elsewhere a changed rubric would look like a changed judge as well.
 */
export function sharedJudges(before: SavedCase, after: SavedCase) {
  const [left, right] = [judgedFindings(before), judgedFindings(after)];
  const rubrics = new Set(left.map(rubricOf));
  const shared = new Set(right.map(rubricOf).filter((hash) => rubrics.has(hash)));
  const judges = (findings: JudgedFinding[]) => judgesOf(findings.filter((finding) => shared.has(rubricOf(finding))));
  return { before: judges(left), after: judges(right), any: shared.size > 0 };
}

/** The agent's inputs. A judge test runs no agent: its fixture is the whole case that the judge got. */
function inputsOf(saved: SavedCase, records: readonly Execution[]) {
  if (!records.length) return saved.fixtureHash && judgedFindings(saved).length ? [saved.fixtureHash] : [];
  return distinct(records.filter((record) => record.inputAvailable).map((record) => fingerprint(record.input)));
}

export function caseFingerprints(saved: SavedCase): Fingerprints {
  const records = recordsOf(saved);
  const findings = judgedFindings(saved);
  const provenance = (key: keyof Execution['provenance']) => valuesOf(records, (record) => record.provenance[key]);
  return {
    input: inputsOf(saved, records),
    workload: records.length ? workloadFingerprints(workloadOf(saved)) : [],
    rubric: distinct(findings.map(rubricOf)),
    judge: judgesOf(findings),
    task: tasksOf(findings),
    fixture: saved.fixtureHash ? [saved.fixtureHash] : [],
    mode: valuesOf(records, (record) => record.mode),
    adapter: provenance('adapter'),
    agentHash: provenance('agentHash'),
    promptHash: provenance('promptHash'),
    requestedModel: provenance('requestedModel'),
    modelVersion: provenance('modelVersion'),
    sampling: provenance('sampling'),
    tools: provenance('tools'),
    toolDefinitions: provenance('toolDefinitions'),
    seed: provenance('seed'),
    ...conditionValues(saved),
  };
}

/** The declarable fields that come from a record's provenance. */
const provenanceFields = runVariables.filter((field) => field !== 'mode');

/** The fields that some of a case's records don't have, so that its fingerprints may be incomplete. */
export function partlyRecorded(saved: SavedCase): ReadonlySet<ComparedField> {
  const missing = new Set<ComparedField>();
  for (const { inputAvailable, provenance } of recordsOf(saved)) {
    if (!inputAvailable) missing.add('input');
    for (const field of provenanceFields) if (provenance[field] === null) missing.add(field);
  }
  if (judgedFindings(saved).some(({ evaluation }) => !evaluation.taskFingerprint)) missing.add('task');
  return missing;
}

/** The fields whose evidence was redacted, so that equal values may stand for different ones. */
export function redactedFields(saved: SavedCase): ReadonlySet<ComparedField> {
  const redacted = new Set<ComparedField>();
  for (const { input, provenance } of recordsOf(saved)) {
    if (hasMask(input)) redacted.add('input');
    for (const field of provenanceFields) if (hasMask(provenance[field])) redacted.add(field);
  }
  // A judge gets the redacted requirement, so its hash can't show a difference either.
  for (const { expected, evaluation } of judgedFindings(saved)) {
    if (hasMask(expected) || hasMask(evaluation.criterion)) redacted.add('rubric');
    if (evaluation.taskFingerprint?.redacted) redacted.add('task');
  }
  return redacted;
}

/** Whether any trial judged something. */
export const wasJudged = (saved: SavedCase) => judgedFindings(saved).length > 0;
/** Whether some verdict is from a plain evaluator, whose instructions the report doesn't have. */
export const hasUnnamedJudge = (saved: SavedCase) =>
  judgedFindings(saved).some((finding) => evaluatorOf(finding) && !finding.evaluation.judge);
