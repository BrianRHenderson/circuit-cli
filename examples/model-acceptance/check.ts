// Decides whether the reports hold all the evidence that the workload asks for. It reads files and runs
// nothing, so an earlier run can be checked again.
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  pairReports,
  parseReport,
  type Execution,
  type SavedAttempt,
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
  /**
   * `failed`: a trial shows a complete answer of the model that didn't pass, or it follows from one. All
   * others are `incomplete`: the evidence is missing, or doesn't show what the model did.
   */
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
  /** The place of an earlier attempt in its trial. The last one, which decides, isn't named. */
  attempt?: number;
  /** The field of the report's summary or of runs.json. */
  field?: string;
  expected?: string | number | null;
  observed?: string | number | null;
  /** The ID of the attempt or the execution that the reason is about. */
  evidence?: string;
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

/** The first process of one model, and its report. */
interface Opened {
  model: string;
  process?: Process;
  /** Absent when the file can't be used, or can't be from this process. */
  loaded?: Loaded;
  result: ModelResult;
  reject: Reject;
}
/** What the check found for one model. */
interface Side {
  result: ModelResult;
  report?: SavedReport;
  /** The IDs of the declared scenarios that ran live only. */
  live: Set<string>;
  offline: OfflineControl[];
  circuit: Set<string>;
}

/** One process, as runs.json has it. */
interface Process {
  model?: string;
  /** Absent when a field has no valid value. */
  run?: ModelRun;
  /** Nothing in the record is damaged or contradicts itself. */
  sound: boolean;
  /** The exit code wasn't 0. */
  exit?: Reason;
}

const isText = (value: unknown) => typeof value === 'string' && value !== '';
const isTime = (value: unknown) =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const validFields: Record<keyof ModelRun, (value: unknown) => boolean> = {
  model: isText,
  report: isText,
  status: (value) => value === null || (Number.isSafeInteger(value) && (value as number) >= 0),
  // By its form: the names differ between systems, and the folder can be checked on another one.
  signal: (value) => value === null || (typeof value === 'string' && /^SIG[A-Z0-9]+$/.test(value)),
  launchedAt: isTime,
  endedAt: isTime,
};

/** Checks one record by itself. It never quotes a value that isn't valid. */
function readProcess(saved: unknown, { models }: Workload, reasons: Reason[]): Process {
  const run = (saved ?? {}) as ModelRun;
  const damaged = Object.entries(validFields).flatMap(([field, valid]) =>
    valid(run[field as keyof ModelRun]) ? [] : [field],
  );
  const model = damaged.includes('model') ? undefined : run.model;
  const about = { ...(model && { model }), ...(!damaged.includes('report') && { report: basename(run.report) }) };
  let sound = true;
  const reject = (code: string, message: string, detail?: Detail) => {
    sound = false;
    reasons.push({ kind: 'incomplete', code, message, ...about, ...detail });
  };
  for (const field of damaged)
    reject('process-malformed', 'A field of the process record has no valid value.', { field });
  if (model && !models.includes(model)) reject('process-unexpected', 'The workload has no such model.');
  if (damaged.length) return { model, sound };
  const { status, signal, launchedAt, endedAt } = run;
  // Node gives one of them. Neither means that the process didn't start.
  if (status !== null && signal !== null)
    reject('process-contradiction', 'The process has an exit code, and a signal that ended it.', {
      field: 'signal',
      expected: null,
      observed: signal,
    });
  if (Date.parse(endedAt) < Date.parse(launchedAt))
    reject('process-times', 'The process ended before it was launched.', { expected: launchedAt, observed: endedAt });
  if (status === 0) return { model, run, sound };
  const exit: Reason = {
    kind: 'incomplete',
    code: 'process-status',
    message: "The process didn't exit with 0.",
    ...about,
    expected: 0,
    observed: status ?? signal,
  };
  reasons.push(exit);
  return { model, run, sound, exit };
}

/** All of runs.json, also what isn't about a declared model. Empty when it isn't a list. */
async function readProcesses(directory: string, workload: Workload, reasons: Reason[]): Promise<Process[]> {
  let saved: unknown;
  try {
    saved = JSON.parse(await readFile(join(directory, RUNS_FILE), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(saved)) return [];
  const processes = saved.map((item) => readProcess(item, workload, reasons));
  const runs = processes.flatMap(({ run, sound }) => (run && sound ? [run] : []));
  runs.sort((a, b) => Date.parse(a.launchedAt) - Date.parse(b.launchedAt));
  // accept.ts reads both times one after the other, so not even a coarse clock makes them overlap.
  for (const [index, run] of runs.entries()) {
    const before = runs[index - 1];
    if (before && Date.parse(run.launchedAt) < Date.parse(before.endedAt))
      reasons.push({
        kind: 'incomplete',
        code: 'process-overlap',
        message: 'The process started before the one before it had ended.',
        model: run.model,
        report: basename(run.report),
        expected: before.endedAt,
        observed: run.launchedAt,
      });
  }
  return processes;
}

/** What is wrong with a file, without a piece of it: JSON.parse quotes the text where it stopped. */
function describeLoadError(error: unknown) {
  if (error instanceof SyntaxError) return 'It is not valid JSON.';
  if ((error as NodeJS.ErrnoException).code) return "It can't be opened.";
  return (error as Error).message;
}

/** A case's own summary as the file has it. The reader leaves it out, and counts the trials instead. */
type Summary = Record<string, unknown> | undefined;
interface Loaded {
  report: SavedReport;
  /** One for each case of `report`, in the same order. */
  summaries: Summary[];
}

async function readReport(directory: string, run: ModelRun, reject: Reject): Promise<Loaded | undefined> {
  let loaded: Loaded;
  try {
    // Not with loadReport, so the summaries are from the same text as the trials. It reads the same way.
    const saved = JSON.parse(await readFile(join(directory, basename(run.report)), 'utf8'));
    const report = parseReport(saved);
    loaded = { report, summaries: saved.cases.map((item: { report?: Summary }) => item.report) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') reject('report-missing', 'The run left no report.');
    else reject('report-unreadable', `The report can't be used. ${describeLoadError(error)}`);
    return undefined;
  }
  const { startedAt } = loaded.report;
  const started = startedAt === undefined ? NaN : Date.parse(startedAt);
  if (started >= Date.parse(run.launchedAt) && started <= Date.parse(run.endedAt)) return loaded;
  reject('report-stale', "The report isn't from this run. It has to start while the process runs.", {
    expected: `${run.launchedAt} to ${run.endedAt}`,
    observed: startedAt ?? null,
  });
  return undefined;
}

/**
 * Compares each summary with its trials, which the reader has counted. Returns the cases that contradict
 * themselves, here or in a verdict: nothing in them proves a failure.
 */
function checkSummaries({ report, summaries }: Loaded, { scenarios }: Workload, reject: Reject): Set<SavedCase> {
  const doubtful = new Set(report.cases.filter((saved) => saved.disagreements));
  for (const [index, saved] of report.cases.entries()) {
    const summary = summaries[index];
    if (!summary) continue;
    // `planned` is the reader's own source, and checkScenario compares it with the workload.
    const { planned, passed, failed, errors, inconclusive, missing } = saved.counts;
    const criticalViolations = saved.trials.filter(({ critical }) => critical).length;
    const counted = { passed, failed, errors, inconclusive, missing, criticalViolations, passRate: passed / planned };
    const required = scenarios.find(({ id }) => id === saved.id);
    for (const [field, expected] of Object.entries(counted)) {
      const value = summary[field];
      if (value === expected) continue;
      doubtful.add(saved);
      const isNumber = typeof value === 'number';
      reject('inconsistent-counts', `The case's summary ${isNumber ? "doesn't fit its trials" : 'lacks a number'}.`, {
        ...(required && { case: required.caseId }),
        id: saved.id,
        field,
        expected,
        observed: isNumber ? value : null,
      });
    }
  }
  return doubtful;
}

/** The parts of a report that say how the whole run went. */
function checkRun(run: ModelRun, { exitCode, errors, cases }: SavedReport, reject: Reject) {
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

/** How the last model call ended. An agent that got no reply to it decided without the model. */
function lastReply({ events }: Execution): 'answered' | 'interrupted' | 'unanswered' {
  const last = events.filter((event) => event.type === 'model.requested').at(-1);
  for (const event of events) {
    if (!('operationId' in event) || event.operationId !== last?.operationId) continue;
    if (event.type === 'model.responded') return 'answered';
    if (event.type === 'model.failed' && event.error.name === 'ModelInterruptedError') return 'interrupted';
  }
  return 'unanswered';
}
/** The agent threw right after a reply, so what it couldn't use was the model's answer. */
const refusedAnswer = ({ status, events }: Execution) =>
  status === 'failed' && events.at(-2)?.type === 'model.responded';
const reportedModels = ({ events }: Execution) =>
  events.flatMap((event) => (event.type === 'model.responded' && event.usage.model ? [event.usage.model] : []));

/** The attempts and executions that stand for more than one trial, by the trials that have them. */
type Reused = Map<SavedTrial, { code: string; message: string; evidence?: string }[]>;

/**
 * Circuit gives each attempt and each execution an ID of its own, whatever the model answers. When two
 * trials have the same one, nothing says which of them it belongs to, so it's evidence for neither.
 */
function findReused(sides: readonly Opened[], { scenarios }: Workload): Reused {
  const uses = new Map<
    string,
    { code: string; message: string; id: string; attempts: number; trials: Set<SavedTrial> }
  >();
  // One attempt can have several executions, or one that the test added again. Each counts once here.
  const add = (scope: string, code: string, message: string, trial: SavedTrial, ids: string[]) => {
    for (const id of new Set(ids)) {
      const key = JSON.stringify([scope, code, id]);
      const use = uses.get(key) ?? { code, message, id, attempts: 0, trials: new Set() };
      use.attempts++;
      use.trials.add(trial);
      uses.set(key, use);
    }
  };
  const declared = new Set(scenarios.map(({ id }) => id));
  for (const { model, process, loaded } of sides) {
    // What proves nothing by itself can't make the evidence of the other model doubtful either.
    if (!process?.sound || !loaded) continue;
    for (const { id, trials } of loaded.report.cases.filter((saved) => declared.has(saved.id)))
      for (const trial of trials)
        for (const { trialId, records } of trial.attempts) {
          const own = records.filter((record) => record.testId === id);
          const executions = own.map((record) => record.id);
          // Within one report every copy counts. Only evidence that names its model is held against the other.
          const isNamed = own.every(({ provenance }) => provenance.requestedModel === model);
          for (const scope of isNamed ? [model, 'both'] : [model]) {
            add(scope, 'reused-attempt', 'The attempt is there more than once.', trial, [trialId]);
            add(scope, 'reused-execution', 'The agent run is in more than one attempt.', trial, executions);
          }
        }
  }
  const reused: Reused = new Map();
  for (const { code, message, id, attempts, trials } of uses.values())
    if (attempts > 1)
      for (const trial of trials) {
        // By its form: a report can have any text in this place.
        const evidence = /^[0-9a-f-]{36}$/.test(id) ? { evidence: id } : {};
        const found = reused.get(trial) ?? [];
        // A copy within one report can be found in both scopes.
        if (!found.some((other) => other.code === code && other.evidence === evidence.evidence))
          reused.set(trial, [...found, { code, message, ...evidence }]);
      }
  return reused;
}

/**
 * What shows that Circuit didn't try again after this attempt. It does so after an outage only, and the
 * report doesn't say what an error was, so an attempt with nothing here can still have been another error.
 * What the records show relies on the suite: its test runs the agent once and catches nothing, and the agent
 * does nothing between a reply and reading it that could be an outage.
 */
function noOutage({ verdict, critical, evidence, evidenceError, cleanupErrors, records }: SavedAttempt, id: string) {
  if (verdict !== 'error') return verdict;
  if (critical) return 'critical violation';
  if (evidence === 'blocked') return 'refused setup';
  if (cleanupErrors.length) return 'failed cleanup';
  if (evidenceError) return 'evidence error';
  for (const record of records) {
    const { testId, status, events } = record;
    if (testId !== id) continue;
    if (refusedAnswer(record)) return 'rejected answer';
    if (status === 'completed' || status === 'cancelled') return status + ' run';
    const last = events.at(-2);
    if (last?.type === 'model.failed' && last.error.name === 'ModelInterruptedError') return 'interruption';
  }
  return undefined;
}

/** The commit, and what is known about its files when they aren't certain to be unchanged. */
function revisionOf({ provenance: { gitCommit, gitDirty } }: Execution) {
  if (gitCommit === null) return null;
  return gitCommit + (gitDirty === undefined ? ', files unknown' : gitDirty ? ', files changed' : '');
}

/** What the trials of one scenario are checked against. */
interface Expectation {
  /** The case's ID. */
  id: string;
  model: string;
  revision: string;
  retries: number;
  reused: Reused;
}

/**
 * Checks one trial by its final attempt. The ones before it only have to be possible. Returns whether the
 * trial proves that the model failed: it needs the same evidence as one that passes.
 */
function checkTrial(trial: SavedTrial, expectation: Expectation, report: Reject): boolean {
  const { attempts, verdict } = trial;
  const { id, model, revision, retries, reused } = expectation;
  let usable = true;
  const reject: Reject = (...reason) => {
    usable = false;
    report(...reason);
  };
  const compare = (code: string, message: string, expected: string, observed: string | null) => {
    if (observed !== expected) reject(code, message, { expected, observed });
  };
  for (const { mode } of attempts.flatMap((attempt) => attempt.records))
    compare('mode', "An agent run wasn't live.", 'live', mode);
  if (attempts.length > retries + 1)
    reject('too-many-attempts', 'The trial has more attempts than the workload allows.', {
      expected: retries + 1,
      observed: attempts.length,
    });
  // After anything but an outage, a pass would hide what happened first.
  for (const [index, earlier] of attempts.slice(0, -1).entries()) {
    // One without a record, or without a name in it, contradicts nothing.
    for (const { testId, provenance } of earlier.records)
      if (testId === id && provenance.requestedModel !== null && provenance.requestedModel !== model)
        reject('requested-model', 'An attempt before a retry asked for another model.', {
          attempt: index + 1,
          expected: model,
          observed: provenance.requestedModel,
        });
    const observed = noOutage(earlier, id);
    if (observed)
      reject('earlier-attempt', "The attempt before a retry wasn't an outage.", {
        attempt: index + 1,
        expected: earlier.verdict === 'error' ? 'outage' : 'error',
        observed,
      });
  }
  for (const { code, message, evidence } of reused.get(trial) ?? []) reject(code, message, { evidence });
  // A test can add records that it made outside the trial. Those name another test.
  const records = attempts.at(-1)!.records.filter((record) => record.testId === id);
  if (!records.length) reject('missing-evidence', 'The final attempt has no record of an agent run.');
  const refused = verdict === 'fail' ? records.filter(refusedAnswer) : [];
  for (const record of records) {
    if (!refused.includes(record)) compare('execution-status', "The agent didn't finish.", 'completed', record.status);
    compare('requested-model', 'The run asked for another model.', model, record.provenance.requestedModel);
    for (const reported of reportedModels(record))
      compare('reported-model', 'The provider answered as another model.', model, reported);
    compare('revision', "The run wasn't on the declared commit without changes.", revision, revisionOf(record));
    const reply = lastReply(record);
    if (reply === 'interrupted') reject('interrupted', "The model's last answer was cut off.");
    if (reply === 'unanswered') reject('unanswered', "The agent's answer has no model reply behind it.");
  }
  const failed = usable && verdict === 'fail';
  const kind = failed ? 'failed' : 'incomplete';
  for (const { status } of refused)
    report('execution-status', "The agent couldn't use the model's answer.", {
      kind,
      expected: 'completed',
      observed: status,
    });
  if (verdict !== 'pass')
    report('trial-verdict', "The trial didn't pass.", { kind, expected: 'pass', observed: verdict });
  return failed;
}

/** Checks one declared scenario. Returns how many of its trials count, and whether one proves a failure. */
function checkScenario(
  saved: SavedCase,
  required: RequiredScenario,
  expectation: Omit<Expectation, 'id' | 'retries'>,
  doubtful: boolean,
  reject: Reject,
): { counted: number; failed: boolean } {
  if (saved.name !== required.title)
    reject('title', 'The case has another title.', { expected: required.title, observed: saved.name });
  if (saved.fixtureHash !== required.fixture)
    reject('fixture', 'The case has another fixture.', { expected: required.fixture, observed: saved.fixtureHash });
  if (saved.counts.planned !== required.trials)
    reject('planned-trials', 'The case planned another number of trials.', {
      expected: required.trials,
      observed: saved.counts.planned,
    });
  // Another test, or one that contradicts itself, says nothing about the declared one.
  const trusted = !doubtful && saved.name === required.title && saved.fixtureHash === required.fixture;
  let counted = 0;
  let failed = false;
  for (let number = 1; number <= required.trials; number++) {
    let sound = true;
    const rejectTrial: Reject = (code, message, detail) => {
      sound = false;
      reject(code, message, { ...detail, ...(!trusted && { kind: 'incomplete' }), trial: number });
    };
    // One at most: the reader refuses a report in which a number repeats.
    const trial = saved.trials.find((item) => item.trial === number);
    if (!trial) rejectTrial('missing-trial', 'The trial has no outcome.');
    else if (checkTrial(trial, { ...expectation, id: saved.id, retries: required.retries }, rejectTrial) && trusted)
      failed = true;
    if (sound) counted++;
  }
  if (saved.verdict !== 'pass')
    reject('case-verdict', "The case didn't pass.", {
      kind: failed && saved.verdict === 'fail' ? 'failed' : 'incomplete',
      expected: 'pass',
      observed: saved.verdict,
    });
  return { counted, failed };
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
    else if (modes === 'mock') {
      offline.push({ model, id, name: saved.name, verdict: saved.verdict, outcomes: saved.trials.length });
      if (saved.verdict !== 'pass')
        reject('control-verdict', "An offline test didn't pass. No model took part in it.", {
          ...detail,
          expected: 'pass',
          observed: saved.verdict,
        });
    } else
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

/** Reads what a model's process left. Nothing in the report is judged yet. */
async function openModel(
  model: string,
  processes: readonly Process[],
  directory: string,
  reasons: Reason[],
): Promise<Opened> {
  const own = processes.filter((item) => item.model === model);
  // The first one, so a later success can't take the place of a failure.
  const process = own[0];
  const run = process?.run;
  const file = run && basename(run.report);
  // Without a sound process record, nothing says that the report shows what this model did.
  const reject: Reject = (code, message, detail) =>
    reasons.push({
      kind: 'incomplete',
      code,
      message,
      model,
      ...(file && { report: file }),
      ...detail,
      ...(!process?.sound && { kind: 'incomplete' }),
    });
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
  if (!own.length) reject('process-missing', 'Nothing says how the process for this model ended.');
  if (own.length > 1)
    reject('process-repeated', 'The model ran more than once.', { expected: 1, observed: own.length });
  const loaded = run && (await readReport(directory, run, reject));
  if (loaded) result.reportStatus = loaded.report.exitCode;
  // A process that a signal ended did start, and a report is written after the last trial.
  if (loaded && run.status === null && run.signal === null) {
    reject('report-unlaunched', "The process never started, so the report can't be from it.");
    return { model, process, result, reject };
  }
  return { model, process, loaded, result, reject };
}

function checkModel(
  { model, process, loaded, result, reject }: Opened,
  workload: Workload,
  revision: string,
  reused: Reused,
  reasons: readonly Reason[],
): Side {
  const side: Side = { result, live: new Set(), offline: [], circuit: new Set() };
  if (!process?.run || !loaded) return side;
  const { run, sound, exit } = process;
  const { report } = loaded;
  side.report = report;
  checkRun(run, report, reject);
  const doubtful = checkSummaries(loaded, workload, reject);
  const { found, offline } = sortCases(report, workload, model, reject);
  side.offline = offline;
  const reported = new Set<string>();
  let failed = false;
  for (const { required, saved } of found) {
    const before = reasons.length;
    const expectation = { model, revision, reused };
    const trials = checkScenario(saved, required, expectation, doubtful.has(saved), (code, message, detail) =>
      reject(code, message, { ...detail, case: required.caseId, id: saved.id }),
    );
    result.trials += trials.counted;
    failed ||= trials.failed;
    if (reasons.length === before && !doubtful.has(saved)) result.scenarios++;
    result.retries += saved.trials.reduce((sum, trial) => sum + trial.attempts.length - 1, 0);
    const records = recordsOf(saved);
    if (records.length && records.every(({ mode }) => mode === 'live')) side.live.add(saved.id);
    for (const record of records) {
      side.circuit.add(record.provenance.framework);
      for (const name of reportedModels(record)) reported.add(name);
    }
  }
  result.reportedAs = [...reported].sort();
  // An exit code of 1 proves nothing by itself: a refused request and a failed offline test give it too.
  const kindOf = (status: number | null) => (failed && sound && status === 1 ? 'failed' : 'incomplete');
  if (exit) exit.kind = kindOf(run.status);
  if (report.exitCode !== 0)
    reject('report-status', "The report's exit code isn't 0.", {
      kind: kindOf(report.exitCode),
      expected: 0,
      observed: report.exitCode,
    });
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
  const processes = await readProcesses(directory, workload, reasons);
  const opened = [
    await openModel(models[0]!, processes, directory, reasons),
    await openModel(models[1]!, processes, directory, reasons),
  ] as const;
  // Before any trial is judged, because the same evidence can be in both reports.
  const reused = findReused(opened, workload);
  const [first, second] = [
    checkModel(opened[0], workload, revision, reused, reasons),
    checkModel(opened[1], workload, revision, reused, reasons),
  ];
  const comparable = checkPairs(first, second, workload, reasons);
  const offline = [...first.offline, ...second.offline];
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const both = (field: 'scenarios' | 'trials') => first.result[field] + second.result[field];
  return {
    // A failure that is proven stays one, whatever else is missing: more evidence can't undo it.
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
  for (const { kind, code, message, model, field, expected, observed, evidence, trial, attempt, ...where } of reasons) {
    const values = expected === undefined ? '' : ` Expected ${expected}, got ${observed ?? 'nothing'}.`;
    const line = `  ${kind} ${code}${model ? ` (${model})` : ''}: ${field ? `${field}: ` : ''}${message}${values}${evidence ? ` Its ID is ${evidence}.` : ''}`;
    const places = groups.get(line) ?? new Set();
    const name = where.case ?? where.id;
    if (name) places.add(name + (trial ? ` trial ${trial}` : '') + (attempt ? ` attempt ${attempt}` : ''));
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
