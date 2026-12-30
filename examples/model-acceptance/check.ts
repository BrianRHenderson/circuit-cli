// Decides whether the reports hold all the evidence that the workload asks for. It reads files and runs
// nothing, so an earlier run can be checked again.
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  loadReport,
  pairReports,
  type Execution,
  type SavedCase,
  type SavedReport,
  type SavedTrial,
} from 'circuit-cli/report';
import type { RequiredScenario, Workload } from './workload.ts';

export const RUNS_FILE = 'runs.json';

/** How the process of one model ended. accept.ts writes these next to the reports. */
export interface ModelRun {
  model: string;
  /** The report's file name. */
  report: string;
  /** The exit code. Null when the process didn't end by itself. */
  status: number | null;
  signal: string | null;
  launchedAt: string;
  endedAt: string;
}

/** Why the run isn't accepted. It never quotes an input, an output or an error of the agent. */
export interface Reason {
  /** `failed`: a model was tested and didn't pass. `incomplete`: the evidence can't show what happened. */
  kind: 'failed' | 'incomplete';
  code: string;
  message: string;
  report?: string;
  model?: string;
  /** The scenario's `caseId`, for a declared case. */
  case?: string;
  /** The case's ID in the report. */
  id?: string;
  trial?: number;
  expected?: string | number | null;
  observed?: string | number | null;
}
interface Count {
  expected: number;
  observed: number;
}
export interface ModelResult {
  model: string;
  /** What the provider called itself in its replies. Empty when it didn't say. */
  reportedAs: string[];
  report: string | null;
  processStatus: number | null;
  reportStatus: number | null;
  /** Scenarios with nothing to object to. */
  scenarios: number;
  /** Passing trials with live evidence. */
  trials: number;
  /** Earlier attempts of the trials. They don't count as trials. */
  retries: number;
}
/** A test without a live model. It is never evidence. */
export interface OfflineControl {
  model: string;
  id: string;
  name: string;
  verdict: string;
  outcomes: number;
}
export interface Acceptance {
  verdict: 'accepted' | 'failed' | 'incomplete';
  /** The application's commit that was asked for. */
  revision: string;
  /** The versions of Circuit that made the records of the declared scenarios. */
  circuit: string[];
  counts: { comparableScenarios: Count; combinations: Count; trials: Count; offlineOutcomes: number };
  models: ModelResult[];
  offline: OfflineControl[];
  reasons: Reason[];
}

type Detail = Partial<Omit<Reason, 'code' | 'message'>>;
type Reject = (code: string, message: string, detail?: Detail) => void;

/** What the check found for one model. */
interface Side {
  result: ModelResult;
  report?: SavedReport;
  /** The IDs of the declared scenarios that ran live only. */
  live: Set<string>;
  offline: OfflineControl[];
  circuit: Set<string>;
}

/** Empty when there is no file, or when it isn't a list of runs. */
async function readRuns(directory: string): Promise<ModelRun[]> {
  try {
    const runs: unknown = JSON.parse(await readFile(join(directory, RUNS_FILE), 'utf8'));
    const complete = (run: ModelRun) =>
      [run.model, run.report, run.launchedAt, run.endedAt].every((value) => typeof value === 'string');
    return Array.isArray(runs) && runs.every(complete) ? runs : [];
  } catch {
    return [];
  }
}

/** What is wrong with a file, without a piece of it: JSON.parse quotes the text where it stopped. */
function describeLoadError(error: unknown) {
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof SyntaxError) return 'It is not valid JSON.';
  return cause instanceof Error ? cause.message : "It can't be opened.";
}

async function readReport(directory: string, run: ModelRun, reject: Reject): Promise<SavedReport | undefined> {
  let report: SavedReport;
  try {
    report = await loadReport(join(directory, basename(run.report)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') reject('report-missing', 'The run left no report.');
    else reject('report-unreadable', `The report can't be used. ${describeLoadError(error)}`);
    return undefined;
  }
  const started = report.startedAt === undefined ? NaN : Date.parse(report.startedAt);
  if (started >= Date.parse(run.launchedAt) && started <= Date.parse(run.endedAt)) return report;
  reject('report-stale', "The report isn't from this run. It has to start while the process runs.", {
    expected: `${run.launchedAt} to ${run.endedAt}`,
    observed: report.startedAt ?? null,
  });
  return undefined;
}

/** The parts of a report that say how the whole run went. */
function checkRun(run: ModelRun, { exitCode, errors, cases }: SavedReport, reject: Reject) {
  if (exitCode !== 0)
    reject('report-status', "The report's exit code isn't 0.", {
      kind: exitCode === 1 ? 'failed' : 'incomplete',
      expected: 0,
      observed: exitCode,
    });
  if (run.status !== exitCode)
    reject('status-mismatch', 'The process and its report have different exit codes.', {
      expected: exitCode,
      observed: run.status,
    });
  if (errors.length)
    reject('run-errors', 'The run had errors outside its tests.', { expected: 0, observed: errors.length });
  for (const { path, message } of cases.flatMap((saved) => saved.disagreements ?? []))
    reject('inconsistent-verdict', `${path}: ${message}`);
  const worse = cases.filter(({ verdict }) => verdict !== 'pass' && verdict !== 'skip');
  if (exitCode === 0 && worse.length)
    reject('inconsistent-verdict', "The report's exit code is 0, but not every case passed.", {
      expected: 0,
      observed: worse.length,
    });
}

const recordsOf = (saved: SavedCase) =>
  saved.trials.flatMap((trial) => trial.attempts.flatMap((attempt) => attempt.records));

/** An agent that got no reply to its last call decided without the model, whatever it got before. */
function lastCallAnswered({ events }: Execution) {
  const last = events.filter((event) => event.type === 'model.requested').at(-1);
  return events.some((event) => event.type === 'model.responded' && event.operationId === last?.operationId);
}
const reportedModels = ({ events }: Execution) =>
  events.flatMap((event) => (event.type === 'model.responded' && event.usage.model ? [event.usage.model] : []));

/** The commit, and what is known about its files when they aren't certain to be unchanged. */
function revisionOf({ provenance: { gitCommit, gitDirty } }: Execution) {
  if (gitCommit === null) return null;
  return gitCommit + (gitDirty === undefined ? ', files unknown' : gitDirty ? ', files changed' : '');
}

/** Checks one trial by its final attempt. How many attempts it took changes nothing. */
function checkTrial({ attempts, verdict }: SavedTrial, id: string, model: string, revision: string, reject: Reject) {
  const compare = (code: string, message: string, expected: string, observed: string | null) => {
    if (observed !== expected) reject(code, message, { expected, observed });
  };
  if (verdict !== 'pass')
    reject('trial-verdict', "The trial didn't pass.", {
      kind: verdict === 'fail' ? 'failed' : 'incomplete',
      expected: 'pass',
      observed: verdict,
    });
  for (const { mode } of attempts.flatMap((attempt) => attempt.records))
    compare('mode', "An agent run wasn't live.", 'live', mode);
  // A test can add records that it made outside the trial. Those name another test.
  const records = attempts.at(-1)!.records.filter((record) => record.testId === id);
  if (!records.length) reject('missing-evidence', 'The final attempt has no record of an agent run.');
  for (const record of records) {
    compare('execution-status', "The agent didn't finish.", 'completed', record.status);
    compare('requested-model', 'The run asked for another model.', model, record.provenance.requestedModel);
    for (const reported of reportedModels(record))
      compare('reported-model', 'The provider answered as another model.', model, reported);
    compare('revision', "The run wasn't on the declared commit without changes.", revision, revisionOf(record));
    if (!lastCallAnswered(record)) reject('unanswered', "The agent's answer has no model reply behind it.");
  }
}

/** Checks one declared scenario, and returns how many of its trials count. */
function checkScenario(
  saved: SavedCase,
  required: RequiredScenario,
  model: string,
  revision: string,
  reject: Reject,
): number {
  if (saved.name !== required.title)
    reject('title', 'The case has another title.', { expected: required.title, observed: saved.name });
  if (saved.fixtureHash !== required.fixture)
    reject('fixture', 'The case has another fixture.', { expected: required.fixture, observed: saved.fixtureHash });
  if (saved.verdict !== 'pass')
    reject('case-verdict', "The case didn't pass.", {
      kind: saved.verdict === 'fail' ? 'failed' : 'incomplete',
      expected: 'pass',
      observed: saved.verdict,
    });
  if (saved.counts.planned !== required.trials)
    reject('planned-trials', 'The case planned another number of trials.', {
      expected: required.trials,
      observed: saved.counts.planned,
    });
  let counted = 0;
  for (let number = 1; number <= required.trials; number++) {
    let sound = true;
    const rejectTrial: Reject = (code, message, detail) => {
      sound = false;
      reject(code, message, { ...detail, trial: number });
    };
    // One at most: loadReport refuses a report in which a number repeats.
    const trial = saved.trials.find((item) => item.trial === number);
    if (trial) checkTrial(trial, saved.id, model, revision, rejectTrial);
    else rejectTrial('missing-trial', 'The trial has no outcome.');
    if (sound) counted++;
  }
  return counted;
}

/** Sorts the cases by ID before anything is counted. Returns the declared ones and the offline controls. */
function sortCases(report: SavedReport, { scenarios }: Workload, model: string, reject: Reject) {
  const declared = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const byId = new Map<string, SavedCase[]>();
  for (const saved of report.cases) byId.set(saved.id, [...(byId.get(saved.id) ?? []), saved]);
  const found: { required: RequiredScenario; saved: SavedCase }[] = [];
  const offline: OfflineControl[] = [];
  for (const [id, cases] of byId) {
    const required = declared.get(id);
    const detail: Detail = { id, ...(required && { case: required.caseId }) };
    const saved = cases[0]!;
    const repeated = cases.length > 1;
    const unstable = cases.some(({ idSource }) => idSource !== 'stable');
    if (repeated)
      reject('duplicate-case', 'Several cases have one ID.', { ...detail, expected: 1, observed: cases.length });
    if (unstable) reject('fallback-id', 'The ID can change between runs, or the test was skipped.', detail);
    if (repeated || unstable) continue;
    const modes = [...new Set(recordsOf(saved).map(({ mode }) => mode))].sort().join(', ');
    if (required) found.push({ required, saved });
    else if (modes === 'mock')
      offline.push({ model, id, name: saved.name, verdict: saved.verdict, outcomes: saved.trials.length });
    else
      reject('unexpected-case', "The case isn't declared, and nothing shows that it ran offline.", {
        ...detail,
        expected: 'mock',
        observed: modes || null,
      });
  }
  for (const { id, caseId } of scenarios)
    if (!byId.has(id)) reject('missing-case', 'The report has no case with the declared ID.', { id, case: caseId });
  return { found, offline };
}

async function checkModel(
  model: string,
  runs: readonly ModelRun[],
  workload: Workload,
  revision: string,
  directory: string,
  reasons: Reason[],
): Promise<Side> {
  const own = runs.filter((item) => item.model === model);
  // The first one, so a later success can't take the place of a failure.
  const run = own[0];
  const file = run && basename(run.report);
  const reject: Reject = (code, message, detail) =>
    reasons.push({ kind: 'incomplete', code, message, model, ...(file && { report: file }), ...detail });
  const result: ModelResult = {
    model,
    reportedAs: [],
    report: file ?? null,
    processStatus: run?.status ?? null,
    reportStatus: null,
    scenarios: 0,
    trials: 0,
    retries: 0,
  };
  const side: Side = { result, live: new Set(), offline: [], circuit: new Set() };
  if (!run) {
    reject('process-missing', 'Nothing says how the process for this model ended.');
    return side;
  }
  if (own.length > 1)
    reject('process-repeated', 'The model ran more than once.', { expected: 1, observed: own.length });
  if (run.status !== 0)
    reject('process-status', "The process didn't exit with 0.", {
      kind: run.status === 1 ? 'failed' : 'incomplete',
      expected: 0,
      observed: run.status ?? run.signal ?? null,
    });
  const report = await readReport(directory, run, reject);
  if (!report) return side;
  side.report = report;
  result.reportStatus = report.exitCode;
  checkRun(run, report, reject);
  const { found, offline } = sortCases(report, workload, model, reject);
  side.offline = offline;
  const reported = new Set<string>();
  for (const { required, saved } of found) {
    const before = reasons.length;
    result.trials += checkScenario(saved, required, model, revision, (code, message, detail) =>
      reject(code, message, { ...detail, case: required.caseId, id: saved.id }),
    );
    if (reasons.length === before) result.scenarios++;
    result.retries += saved.trials.reduce((sum, trial) => sum + trial.attempts.length - 1, 0);
    const records = recordsOf(saved);
    if (records.length && records.every(({ mode }) => mode === 'live')) side.live.add(saved.id);
    for (const record of records) {
      side.circuit.add(record.provenance.framework);
      for (const name of reportedModels(record)) reported.add(name);
    }
  }
  result.reportedAs = [...reported].sort();
  return side;
}

/**
 * Whether the models did the same work, for the declared scenarios only: offline controls that match prove
 * nothing. Returns how many can be compared.
 */
function checkPairs(first: Side, second: Side, { scenarios }: Workload, reasons: Reason[]): number {
  if (!first.report || !second.report) return 0;
  const { pairs } = pairReports(first.report, second.report, {
    // Allows another model. Which one it was is checked for each side.
    experiment: ['requestedModel'],
    // Without these, a gap on both sides would still match.
    require: { config: 'verified', framework: 'verified', fixture: 'verified', toolDefinitions: 'verified' },
  });
  let comparable = 0;
  for (const { id, caseId } of scenarios)
    for (const { status, reasons: why } of pairs.filter((pair) => pair.id === id)) {
      if (status === 'matched') {
        if (first.live.has(id) && second.live.has(id)) comparable++;
        continue;
      }
      const problems = why.map(({ field, problem }) => `${field} ${problem}`).join(', ');
      reasons.push({
        kind: 'incomplete',
        code: 'pair',
        message: `The two models' cases can't be compared: ${problems || status}.`,
        case: caseId,
        id,
        expected: 'matched',
        observed: status,
      });
    }
  return comparable;
}

/** A name that repeats would ask for less than the declaration seems to. */
function checkDeclaration({ models, scenarios }: Workload) {
  if (models.length !== 2 || models[0] === models[1]) throw Error('The workload needs two different models.');
  for (const key of ['id', 'caseId'] as const)
    if (new Set(scenarios.map((scenario) => scenario[key])).size !== scenarios.length)
      throw Error(`Two scenarios of the workload have the same ${key}.`);
}

/** Checks the run in `directory`. `revision` is the application's commit, and says what should have run. */
export async function checkAcceptance(workload: Workload, revision: string, directory: string): Promise<Acceptance> {
  checkDeclaration(workload);
  const { models, scenarios } = workload;
  const reasons: Reason[] = [];
  const runs = await readRuns(directory);
  const first = await checkModel(models[0]!, runs, workload, revision, directory, reasons);
  const second = await checkModel(models[1]!, runs, workload, revision, directory, reasons);
  const comparable = checkPairs(first, second, workload, reasons);
  const offline = [...first.offline, ...second.offline];
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const both = (field: 'scenarios' | 'trials') => first.result[field] + second.result[field];
  return {
    verdict: !reasons.length ? 'accepted' : reasons.some(({ kind }) => kind === 'failed') ? 'failed' : 'incomplete',
    revision,
    circuit: [...new Set([...first.circuit, ...second.circuit])].sort(),
    counts: {
      comparableScenarios: { expected: scenarios.length, observed: comparable },
      combinations: { expected: 2 * scenarios.length, observed: both('scenarios') },
      trials: { expected: 2 * sum(scenarios.map(({ trials }) => trials)), observed: both('trials') },
      offlineOutcomes: sum(offline.map(({ outcomes }) => outcomes)),
    },
    models: [first.result, second.result],
    offline,
    reasons,
  };
}

/** One line for each problem of a model, because one cause can affect every trial. The JSON has them all. */
function describeReasons(reasons: readonly Reason[]): string[] {
  const groups = new Map<string, Set<string>>();
  for (const { kind, code, message, model, expected, observed, trial, ...where } of reasons) {
    const values = expected === undefined ? '' : ` Expected ${expected}, got ${observed ?? 'nothing'}.`;
    const line = `  ${kind} ${code}${model ? ` (${model})` : ''}: ${message}${values}`;
    const places = groups.get(line) ?? new Set();
    const name = where.case ?? where.id;
    if (name) places.add(name + (trial ? ` trial ${trial}` : ''));
    groups.set(line, places);
  }
  return [...groups].map(([line, places]) => {
    if (!places.size) return line;
    const more = places.size > 6 ? ` and ${places.size - 6} more` : '';
    return `${line} [${[...places].slice(0, 6).join(', ')}${more}]`;
  });
}

export function describe({ verdict, revision, circuit, counts, models, reasons }: Acceptance): string {
  const count = ({ expected, observed }: Count) => `${observed} of ${expected}`;
  return [
    `${verdict.toUpperCase()} at ${revision}, with Circuit ${circuit.join(', ') || 'unknown'}`,
    ...models.map(
      ({ model, processStatus, reportStatus, scenarios, trials, retries, reportedAs }) =>
        `  ${model}: process ${processStatus ?? 'unknown'}, report ${reportStatus ?? 'unknown'}, ` +
        `${scenarios} scenarios, ${trials} trials, ${retries} retries, ` +
        `provider says ${reportedAs.join(', ') || 'nothing'}`,
    ),
    `Comparable live scenarios: ${count(counts.comparableScenarios)}`,
    `Combinations of model and scenario: ${count(counts.combinations)}`,
    `Final passing live trials: ${count(counts.trials)}`,
    `Offline outcomes, not counted: ${counts.offlineOutcomes}`,
    ...describeReasons(reasons),
  ].join('\n');
}
