// Reads saved JSON reports into one shape, whatever version wrote them. Part of `circuit-cli/report`, so
// nothing here may load Vitest.
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Finding, Verdict } from './matchers.js';
import type { Mismatch } from './mismatch.js';
import { errorMessage, validateExecution, type Execution } from './records.js';
import { checkCase, findDisagreements, type Disagreement } from './report-consistency.js';
import { REPORT_VERSIONS } from './report-version.js';
import { caseMetrics, type CaseMetrics } from './saved-metrics.js';
import { ENGINE_ID_SOURCE } from './runner/types.js';
import { savedCallFailure, savedUnansweredCalls, type CallFailure, type UnansweredCalls } from './unanswered.js';

/**
 * What an attempt left to look at. `recorded`: at least one execution, which may still have failed or
 * have no output. `blocked`: the setup was refused, so the agent didn't run, or not to the end.
 * `missing`: neither, such as a test that failed before its first run.
 */
export type Evidence = 'recorded' | 'blocked' | 'missing';

/** Which value couldn't be recorded as plain JSON, and how to fix it. The value itself isn't here. */
export interface SavedEvidenceError {
  code: string;
  /** Where the value was, such as `$.metadata`. */
  path: string;
  reason: string;
  hint: string;
}

/** One try of a trial, with only its own records and findings. */
export interface SavedAttempt {
  trialId: string;
  verdict: Verdict;
  critical: boolean;
  /** Absent for a pass. For a blocked attempt, the reason is in the case's `configurationErrors`. */
  error?: string;
  /** Where a failed Vitest matcher saw the first difference. Absent when it can't say, and before 1.0.0-rc.5. */
  mismatch?: Mismatch;
  /** Set when the attempt failed because a value couldn't be recorded. */
  evidenceError?: SavedEvidenceError;
  /** The live model call that ended the attempt without a reply. Absent when nothing shows one, and before 1.0.1. */
  failure?: CallFailure;
  /** Executions with a live model call that got no reply. Absent when there is none, and before 1.0.1. */
  unansweredCalls?: UnansweredCalls;
  cleanupErrors: string[];
  evidence: Evidence;
  records: Execution[];
  findings: Finding[];
  /** Paths of saved evidence, as the run wrote them. */
  artifacts: string[];
}
export interface SavedTrial {
  trial: number;
  /** The final verdict: the last attempt's. */
  verdict: Verdict;
  critical: boolean;
  /** The last attempt's evidence. */
  evidence: Evidence;
  /** Every try, in order. Only outages are retried, so there is usually one. */
  attempts: SavedAttempt[];
}
/** Trials by their final verdict. A retried trial counts once. */
export interface TrialCounts {
  planned: number;
  passed: number;
  failed: number;
  errors: number;
  inconclusive: number;
  /** Planned trials without an outcome. */
  missing: number;
  /** How many of `errors` were blocked. */
  blocked: number;
}
export interface SavedCase {
  id: string;
  /** `vitest` marks an ID that can change between runs. */
  idSource: 'stable' | typeof ENGINE_ID_SOURCE;
  name: string;
  location: string;
  /** Absent when the test didn't run, and in version 1. */
  durationMs?: number;
  verdict: Verdict | 'skip';
  message: string;
  fixtureHash: string | null;
  configHash: string | null;
  /** Why trials were blocked, with how many each reason stopped. */
  configurationErrors: { message: string; blockedTrials: number }[];
  counts: TrialCounts;
  /** Absent when the case has no report, such as a skipped one. */
  metrics?: CaseMetrics;
  /** Verdicts that nothing in the report explains. Absent when they all agree. The counts are still usable. */
  disagreements?: Disagreement[];
  /** Empty for a skipped test, a plain Vitest test and a test that ended before it could report. */
  trials: SavedTrial[];
}
export interface SavedReport {
  /** The version of the file. The rest has the same shape for all of them. */
  version: (typeof REPORT_VERSIONS)[number];
  exitCode: number;
  /** Faults of the run itself, outside any test. */
  errors: string[];
  /** When the run started: an ISO 8601 time in UTC. Absent in reports from before 0.50.0. */
  startedAt?: string;
  /** Absent in version 1. */
  durationMs?: number;
  cases: SavedCase[];
}

// Loose, because reports carry more than this view, such as comparisons.
const verdict = z.enum(['pass', 'fail', 'error', 'inconclusive']);
const count = z.int().nonnegative();
/** What a judge said, also before an appeal replaced it. */
const judged = {
  verdict: verdict.exclude(['error']),
  explanation: z.string(),
  evidence: z.array(z.looseObject({ eventId: z.string(), excerpt: z.string().optional() })),
  evaluator: z.looseObject({ provider: z.string(), model: z.string() }),
};
const appeal = z.discriminatedUnion('status', [
  z.looseObject({ status: z.enum(['upheld', 'overturned']), original: z.looseObject(judged) }),
  z.looseObject({ status: z.literal('skipped') }),
]);
const evaluation = z.looseObject({
  ...judged,
  criterion: z.string(),
  appeal: appeal.optional(),
  judge: z.looseObject({ name: z.string(), hash: z.string() }).optional(),
  taskFingerprint: z.looseObject({ hash: z.string().nullable(), redacted: z.boolean().optional() }).optional(),
});
const finding = z.looseObject({
  matcher: z.string(),
  verdict,
  negated: z.boolean(),
  explanation: z.string(),
  evidenceIds: z.array(z.string()),
  durationMs: z.number(),
  evaluation: evaluation.optional(),
});
const side = z.union([
  z.object({ missing: z.literal(true) }),
  z.object({ text: z.string(), cut: z.literal(true).optional() }),
  // Last, because an object without a value is one of the others.
  z.object({ value: z.json() }),
]);
const mismatch = z.object({
  matcher: z.string(),
  path: z.array(z.union([z.string(), z.number()])),
  expected: side,
  actual: side,
});
const attempt = z.looseObject({
  trialId: z.string(),
  verdict,
  configurationError: z.boolean().optional(),
  critical: z.boolean(),
  error: z.string().optional(),
  // Only for people. A project's redaction can mask one of these names, and the report is still good.
  mismatch: mismatch.optional().catch(undefined),
  // Not loose: only these are known to be free of the rejected value.
  evidenceError: z.object({ code: z.string(), path: z.string(), reason: z.string(), hint: z.string() }).optional(),
  failure: savedCallFailure,
  unansweredCalls: savedUnansweredCalls,
  cleanupErrors: z.array(z.string()),
  // Each one is checked with validateExecution, which also checks that its parts agree.
  records: z.array(z.unknown()),
  findings: z.array(finding),
  artifacts: z.array(z.string()),
});
// Version 1 also has the last attempt's records and findings here. They are left alone: `attempts` has them.
const trial = z.looseObject({
  trial: z.int().positive(),
  verdict: verdict.optional(),
  attempts: z.array(attempt).min(1),
});
const testReport = z.looseObject({
  testId: z.string(),
  planned: count,
  minPassRate: z.number().optional(),
  verdict: verdict.optional(),
  metrics: caseMetrics.optional(),
  fixtureHash: z.string().nullable(),
  configHash: z.string(),
  configurationErrors: z.array(z.looseObject({ message: z.string(), blockedTrials: count })).optional(),
  trials: z.array(trial),
});
const caseReport = z.looseObject({
  id: z.string(),
  idSource: z.enum(['stable', ENGINE_ID_SOURCE]).optional(),
  name: z.string(),
  location: z.string(),
  durationMs: z.number().optional(),
  verdict: verdict.or(z.literal('skip')),
  message: z.string(),
  report: testReport.optional(),
});
const runReport = z.looseObject({
  version: z.literal(REPORT_VERSIONS),
  exitCode: z.int(),
  errors: z.array(z.string()),
  startedAt: z.iso.datetime().optional(),
  durationMs: z.number().optional(),
  cases: z.array(caseReport),
});

/** Refuses a version this reader doesn't know before anything is read from the report. */
function checkVersion(value: unknown) {
  const version = (value as { version?: unknown } | null | undefined)?.version;
  if ((REPORT_VERSIONS as readonly unknown[]).includes(version)) return;
  if (version === undefined) throw Error('Not a Circuit JSON report: it has no version.');
  throw Error(
    `Unsupported report version ${JSON.stringify(version)}. This version of Circuit reads versions ${REPORT_VERSIONS.join(' and ')}.`,
  );
}

function readRecord(value: unknown, where: string) {
  try {
    return validateExecution(value);
  } catch (error) {
    throw Error(`Invalid report: ${where}: ${errorMessage(error)}`, { cause: error });
  }
}

function readAttempt(saved: z.infer<typeof attempt>, where: string): SavedAttempt {
  const { trialId, verdict, configurationError, critical, error, evidenceError, cleanupErrors, findings, artifacts } =
    saved;
  const { mismatch, failure, unansweredCalls } = saved;
  const records = saved.records.map((record, index) => readRecord(record, `${where}.records.${index}`));
  return {
    trialId,
    verdict,
    critical,
    ...(error === undefined ? {} : { error }),
    ...(mismatch && { mismatch }),
    ...(evidenceError && { evidenceError }),
    ...(failure && { failure }),
    ...(unansweredCalls && { unansweredCalls }),
    cleanupErrors,
    evidence: configurationError ? 'blocked' : records.length ? 'recorded' : 'missing',
    records,
    findings: findings as unknown as Finding[],
    artifacts,
  };
}

function readTrial(saved: z.infer<typeof trial>, where: string): SavedTrial {
  const attempts = saved.attempts.map((item, index) => readAttempt(item, `${where}.attempts.${index}`));
  const { verdict, critical, evidence } = attempts.at(-1)!;
  return { trial: saved.trial, verdict, critical, evidence, attempts };
}

function countTrials(trials: readonly SavedTrial[], planned: number): TrialCounts {
  const count = (verdict: Verdict) => trials.filter((item) => item.verdict === verdict).length;
  return {
    planned,
    passed: count('pass'),
    failed: count('fail'),
    errors: count('error'),
    inconclusive: count('inconclusive'),
    missing: planned - trials.length,
    blocked: trials.filter((item) => item.evidence === 'blocked').length,
  };
}

function readCase(saved: z.infer<typeof caseReport>, where: string): SavedCase {
  const { id, name, location, durationMs, verdict, message, report } = saved;
  const trials = (report?.trials ?? []).map((item, index) => readTrial(item, `${where}.report.trials.${index}`));
  checkCase(saved, trials, where);
  const counts = countTrials(trials, report?.planned ?? 0);
  const disagreements = findDisagreements(saved, trials, counts, where);
  return {
    id,
    // The first reports had no source. There, only a Circuit test's own ID is stable.
    idSource: saved.idSource ?? (report?.testId === id ? 'stable' : ENGINE_ID_SOURCE),
    name,
    location,
    ...(durationMs === undefined ? {} : { durationMs }),
    verdict,
    message,
    fixtureHash: report?.fixtureHash ?? null,
    configHash: report?.configHash ?? null,
    configurationErrors: (report?.configurationErrors ?? []).map(({ message, blockedTrials }) => ({
      message,
      blockedTrials,
    })),
    counts,
    ...(report?.metrics && { metrics: report.metrics }),
    ...(disagreements.length ? { disagreements } : {}),
    trials,
  };
}

/** Checks a parsed JSON report and returns it in the shape that all versions share. */
export function parseReport(value: unknown): SavedReport {
  checkVersion(value);
  const parsed = runReport.safeParse(value);
  if (!parsed.success)
    throw Error(
      'Invalid report: ' + parsed.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join(', '),
    );
  const { version, exitCode, errors, startedAt, durationMs, cases } = parsed.data;
  return {
    version,
    exitCode,
    errors,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(durationMs === undefined ? {} : { durationMs }),
    cases: cases.map((item, index) => readCase(item, `cases.${index}`)),
  };
}

/** Reads a JSON report file. Errors name the file. */
export async function loadReport(path: string): Promise<SavedReport> {
  const text = await readFile(path, 'utf8');
  try {
    return parseReport(JSON.parse(text));
  } catch (error) {
    throw Error(`${path}: ${errorMessage(error)}`, { cause: error });
  }
}
