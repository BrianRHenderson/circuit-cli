import { randomUUID } from 'node:crypto';
import { ExecutionError } from './core.js';
import { createEnvironment, type Environment, type MaybePromise } from './controllers.js';
import { modelUsage, evidenceErrorOf, serializeError, type EvidenceError, type Execution } from './records.js';
import { mismatchOf, trialScope, type Mismatch } from './mismatch.js';
import { InfrastructureError, hasDeclaredOutage } from './outages.js';
import { callFailureOf, observeAttempt, unansweredCallsOf, type AttemptCalls } from './execution/live-calls.js';
import type { CallFailure, UnansweredCalls } from './unanswered.js';
import type { Finding, Verdict } from './matchers.js';
import type { EvaluationFinding } from './evaluation.js';
import { unusedScripts, unusedScriptsFailure, type UnusedScripts } from './unused-scripts.js';
import {
  ConfigurationError,
  MAX_TIMER_MS,
  raceAbort,
  TrialFailure,
  verdictForName,
  partialField,
  tokenFields,
  type TokenField,
  type TokenCounts,
} from './internal.js';
export type { UnusedScripts } from './unused-scripts.js';
export type Cleanup = () => MaybePromise<void>;
export interface TrialEnvironment extends Environment {
  trialId: string;
  trial: number;
  signal: AbortSignal;
  onCleanup(fn: Cleanup): void;
  critical(fn: () => MaybePromise<void>): Promise<void>;
  /**
   * Records a fault that invalidates this attempt even if the test callback catches the error: an
   * evidence capture failure or a `ConfigurationError`. The first fault is the attempt's diagnostic;
   * a `ConfigurationError` also stops further trials from being scheduled, whenever it arrives.
   * Circuit's `run` calls this itself.
   */
  fault(error: unknown): void;
  records: Execution[];
  findings: Finding[];
  artifacts: string[];
}
export interface Attempt {
  trialId: string;
  verdict: Verdict;
  /** Live dispatch was blocked by the adapter configuration. */
  configurationError?: boolean;
  critical: boolean;
  error?: string;
  /**
   * Where a failed Vitest matcher or `toHaveState` saw the first difference at that time, redacted. `error` has the matcher's message,
   * which can shorten both values until they look the same. Absent when no part of a value is to blame.
   */
  mismatch?: Mismatch;
  evidenceError?: EvidenceError['diagnostic'];
  /** The live model call that ended the attempt without a reply. Absent when nothing shows one. */
  failure?: CallFailure;
  /**
   * Executions with a live model call that got no reply, also in an attempt that passed because its agent
   * handled that. Absent when every live call got one.
   */
  unansweredCalls?: UnansweredCalls;
  cleanupErrors: string[];
  /** Scripted replies left over at the end. Not reported for an attempt with a live run. */
  unusedScripts?: UnusedScripts;
  records: Execution[];
  findings: Finding[];
  artifacts: string[];
}
/** How a trial ended: its last attempt's outcome. Records, findings and model calls are in `attempts`. */
export interface TrialOutcome extends Omit<Attempt, 'records' | 'findings' | 'failure' | 'unansweredCalls'> {
  trial: number;
  /** Every try of the trial, in order. Only outages are retried, so there is usually one. */
  attempts: Attempt[];
}
export interface TrialOptions {
  trials: number;
  minPassRate?: number;
  retries?: number;
  concurrency?: number;
  timeout?: number;
  signal?: AbortSignal;
  /** Fail a trial that would pass with scripted replies left over. */
  strictScripts?: boolean;
  setup?: (env: TrialEnvironment) => MaybePromise<void>;
  finalize?: (result: Attempt) => MaybePromise<void>;
}
export { ConfigurationError, InfrastructureError };
/**
 * True for an `InfrastructureError` (also as a `cause`), or an execution that failed because of
 * one or of a transport failure. These are the errors that trigger retries.
 */
export function isInfrastructureError(error: unknown) {
  return error instanceof ExecutionError ? error.origin === 'infrastructure' : hasDeclaredOutage(error);
}
/**
 * Maps a thrown value to a trial verdict. An `ExecutionError` from the agent's own code (it threw
 * or timed out) or from its `budget` or `testBudget` counts against the pass rate. One
 * caused by infrastructure (an `InfrastructureError` or a transport failure) or by the harness
 * around the agent is an error.
 */
export function classify(error: unknown): Verdict {
  if (error instanceof Error && error.constructor.name === 'JestExtendError') return 'fail';
  if (error instanceof ExecutionError) return error.origin === 'agent' || error.origin === 'budget' ? 'fail' : 'error';
  // Also when an adapter or test wrapped the capture failure in its own error's `cause`.
  if (evidenceErrorOf(error)) return 'error';
  return verdictForName(serializeError(error).name);
}
type Appealed = { appealed: number; overturned: number; overturnRate: number | null };
const tally = (): Appealed => ({ appealed: 0, overturned: 0, overturnRate: null });
/**
 * Appeal outcomes, overall and per judge. The overturn rate is the share of appeals that the
 * appeals judge could decide. Many appeals mean the first judge is often inconclusive.
 */
export function summarizeAppeals(evaluations: EvaluationFinding[]) {
  const summary = { upheld: 0, overturned: 0, skipped: 0, overturnRate: null as number | null };
  const byJudge: Record<string, Appealed> = {};
  for (const e of evaluations) {
    if (!e.appeal) continue;
    if (e.appeal.status === 'skipped') {
      summary.skipped++;
      continue;
    }
    summary[e.appeal.status]++;
    const entry = (byJudge[e.judge?.name ?? 'unnamed'] ??= tally());
    entry.appealed++;
    if (e.appeal.status === 'overturned') entry.overturned++;
    entry.overturnRate = entry.overturned / entry.appealed;
  }
  const appealed = summary.upheld + summary.overturned;
  if (appealed) summary.overturnRate = summary.overturned / appealed;
  return { ...summary, byJudge };
}
export function summarizeMetrics(attempts: Attempt[]) {
  const records = attempts.flatMap((t) => t.records),
    evaluations = attempts.flatMap((t) => t.findings.flatMap((f) => (f.evaluation ? [f.evaluation] : [])));
  const durations = records.map((r) => r.metrics.durationMs).sort((a, b) => a - b);
  function sum(values: (number | null | undefined)[]) {
    return values.length && values.every((v) => v != null) ? values.reduce<number>((a, b) => a + b!, 0) : null;
  }
  // Keep subtotals separate from complete totals used for comparisons and averages.
  function subtotal(field: 'tokens' | 'cost' | TokenField) {
    let known: number | undefined;
    for (const record of records) {
      for (const event of record.events) {
        const value = modelUsage(event)?.[field];
        if (value !== undefined) known = (known ?? 0) + value;
      }
    }
    return known;
  }
  function breakdown(values: (TokenCounts | undefined)[], agent = false) {
    const result: TokenCounts & Partial<Record<(typeof partialField)[TokenField], number>> = {};
    for (const field of tokenFields) {
      const counts = values.map((value) => value?.[field]);
      const total = sum(counts);
      if (total !== null) result[field] = total;
      else {
        const partial = agent ? subtotal(field) : sum(counts.filter((value) => value !== undefined));
        if (partial != null) result[partialField[field]] = partial;
      }
    }
    return result;
  }
  const tokens = sum(records.map((r) => r.metrics.tokens)),
    cost = sum(records.map((r) => r.metrics.cost)),
    partialTokens = tokens === null ? subtotal('tokens') : undefined,
    partialCost = cost === null ? subtotal('cost') : undefined,
    n = durations.length;
  // An appealed finding's first verdict keeps its own usage; both calls count.
  const usages = evaluations.flatMap((e) => [
    e.usage,
    ...(e.appeal && 'original' in e.appeal ? [e.appeal.original.usage] : []),
  ]);
  const evaluatorCost = sum(usages.map((u) => u?.cost));
  return {
    ...breakdown(
      records.map((record) => record.metrics),
      true,
    ),
    executions: n,
    median: n ? (durations[Math.floor((n - 1) / 2)]! + durations[Math.floor(n / 2)]!) / 2 : null,
    p95: durations[Math.ceil(n * 0.95) - 1] ?? null,
    modelCalls: sum(records.map((r) => r.metrics.modelCalls)),
    toolCalls: sum(records.map((r) => r.metrics.toolCalls)),
    tokens,
    cost,
    ...(partialTokens !== undefined && { partialTokens }),
    ...(partialCost !== undefined && { partialCost }),
    averageCost: cost === null ? null : cost / n,
    pricing: records.flatMap((r) =>
      r.events
        .map(modelUsage)
        .filter((u) => u !== undefined)
        .map((u) => ({ source: u.source ?? null, pricing: u.pricing ?? null })),
    ),
    evaluator: {
      ...breakdown(usages),
      calls: evaluations.length,
      tokens: sum(usages.map((u) => u?.tokens)),
      cost: evaluatorCost,
      averageCost: evaluatorCost === null ? null : evaluatorCost / evaluations.length,
      appeals: summarizeAppeals(evaluations),
    },
  };
}
/** Two-sided 95% Wilson score interval for independent binary outcomes. */
export function wilsonInterval(successes: number, total: number) {
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(successes) ||
    total < 0 ||
    successes < 0 ||
    successes > total
  )
    throw Error('Invalid interval counts.');
  if (total === 0) return null;
  const z = 1.959964,
    p = successes / total,
    z2 = z * z,
    denominator = 1 + z2 / total,
    center = p + z2 / (2 * total),
    margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return {
    method: 'wilson' as const,
    confidence: 0.95,
    successes,
    total,
    lower: successes === 0 ? 0 : Math.max(0, (center - margin) / denominator),
    upper: successes === total ? 1 : Math.min(1, (center + margin) / denominator),
  };
}
/** A failure for the forbidden tools the agent tried to call, or undefined when there are none. */
function forbiddenAttempt({ tools }: Environment) {
  const names = tools.forbiddenAttempts().map((name) => JSON.stringify(name));
  if (!names.length) return undefined;
  return new TrialFailure(
    `The agent tried to call forbidden ${names.length === 1 ? 'tool' : 'tools'} ${names.join(', ')}. If the test expects that, use tools.forbid(${names[0]}, { allowAttempt: true }).`,
  );
}
function trialOutcome(trial: number, attempts: Attempt[]): TrialOutcome {
  const {
    records: _records,
    findings: _findings,
    failure: _failure,
    unansweredCalls: _unansweredCalls,
    ...outcome
  } = attempts.at(-1)!;
  return { ...outcome, trial, attempts };
}
export function aggregate(outcomes: TrialOutcome[], planned: number, minPassRate = 1) {
  const count = (v: Verdict) => outcomes.filter((o) => o.verdict === v).length;
  const passed = count('pass'),
    failed = count('fail'),
    errors = count('error'),
    inconclusive = count('inconclusive'),
    missing = planned - outcomes.length;
  const passRate = passed / planned,
    criticalViolations = outcomes.filter((o) => o.critical).length,
    // An undecided critical criterion may hide a violation, which fails the test at any rate.
    // It counts even if the test caught it, as a violation does.
    undecidedCritical = outcomes.some((o) =>
      o.attempts.at(-1)?.findings.some((f) => f.critical && f.verdict === 'inconclusive'),
    );
  const verdict: Verdict =
    errors || missing
      ? 'error'
      : criticalViolations || (failed && (passed + inconclusive) / planned < minPassRate)
        ? 'fail'
        : undecidedCritical || passRate < minPassRate
          ? 'inconclusive'
          : 'pass';
  return {
    trials: outcomes,
    planned,
    passed,
    failed,
    errors,
    inconclusive,
    missing,
    passRate,
    conclusiveSuccessInterval: wilsonInterval(passed, passed + failed),
    minPassRate,
    criticalViolations,
    verdict,
    metrics: summarizeMetrics(outcomes.flatMap((t) => t.attempts)),
  };
}
export type TrialReport = ReturnType<typeof aggregate>;
export async function runTrials(
  callback: (environment: TrialEnvironment, trial: number) => MaybePromise<void>,
  options: TrialOptions,
): Promise<TrialReport> {
  const { trials, minPassRate = 1, retries = 0, concurrency = 1 } = options;
  if (
    !Number.isSafeInteger(trials) ||
    trials < 1 ||
    !Number.isFinite(minPassRate) ||
    minPassRate < 0 ||
    minPassRate > 1 ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isSafeInteger(retries) ||
    retries < 0 ||
    (options.timeout !== undefined &&
      (!Number.isSafeInteger(options.timeout) || options.timeout < 1 || options.timeout > MAX_TIMER_MS))
  )
    throw Error('Invalid trials, minPassRate, timeout, retries or concurrency.');
  const outcomes: TrialOutcome[] = [];
  let next = 1;
  let blocked: string | undefined;
  async function execute(trial: number) {
    const attempts: Attempt[] = [];
    for (let retry = 0; retry <= retries; retry++) {
      const abort = new AbortController(),
        cleanups: Cleanup[] = [];
      const signal = options.signal ? AbortSignal.any([abort.signal, options.signal]) : abort.signal;
      const result: Attempt = {
        trialId: randomUUID(),
        verdict: 'pass',
        critical: false,
        cleanupErrors: [],
        records: [],
        findings: [],
        artifacts: [],
      };
      const liveCalls: AttemptCalls = new Set();
      let pendingCritical = 0;
      // First fault of this attempt, even when the callback catches it.
      let fault: unknown;
      const env: TrialEnvironment = {
        ...createEnvironment(),
        trialId: result.trialId,
        trial,
        signal,
        records: result.records,
        findings: result.findings,
        artifacts: result.artifacts,
        onCleanup(fn) {
          signal.throwIfAborted();
          cleanups.push(fn);
        },
        fault(error) {
          if (error instanceof ConfigurationError) blocked ??= error.message;
          // After a timeout or cancellation, a late fault doesn't replace that outcome.
          if (!signal.aborted) fault ??= error;
        },
        async critical(fn) {
          pendingCritical++;
          try {
            await fn();
          } catch (error) {
            result.critical = true;
            throw error;
          } finally {
            pendingCritical--;
          }
        },
      };
      let timer: NodeJS.Timeout | undefined,
        retryable = false;
      const markError = (error: unknown) => {
        result.cleanupErrors.push(serializeError(error).message);
        result.verdict = 'error';
        retryable = false;
      };
      // A failed critical criterion counts even if the test caught the error, like `critical` itself.
      const markCritical = () => {
        result.critical ||= result.findings.some((f) => f.critical && f.verdict === 'fail');
      };
      const markUnused = () => {
        const unused = unusedScripts(env);
        if (unused) result.unusedScripts = unused;
        return unused;
      };
      try {
        signal.throwIfAborted();
        if (options.timeout)
          timer = setTimeout(
            () =>
              abort.abort(
                Error(
                  `Trial timed out after ${options.timeout} ms. Raise trialTimeout, or timeout if you call runTrials.`,
                ),
              ),
            options.timeout,
          );
        await raceAbort(
          observeAttempt(env, liveCalls, () =>
            trialScope.run(true, async () => {
              await options.setup?.(env);
              signal.throwIfAborted();
              await callback(env, trial);
            }),
          ),
          signal,
        );
        if (fault !== undefined) throw fault;
        if (pendingCritical) throw Error('critical was not awaited. Await it and the function that calls it.');
        markCritical();
        const unused = markUnused();
        const forbidden = forbiddenAttempt(env);
        if (forbidden) throw forbidden;
        if (result.critical) result.verdict = 'fail';
        else if (unused && options.strictScripts) throw unusedScriptsFailure(unused);
      } catch (thrown) {
        let error = fault ?? thrown;
        markCritical();
        markUnused();
        const forbidden = forbiddenAttempt(env);
        // The attempt is certain, so an undecided check doesn't leave the trial undecided.
        if (forbidden && classify(error) === 'inconclusive') error = forbidden;
        result.verdict = classify(error);
        if (error instanceof ConfigurationError) {
          result.configurationError = true;
          blocked ??= error.message;
        }
        result.error = serializeError(error).message;
        const mismatch = mismatchOf(error);
        if (mismatch) result.mismatch = mismatch;
        const evidence = error instanceof ExecutionError ? error.evidenceError : evidenceErrorOf(error)?.diagnostic;
        if (evidence) result.evidenceError = evidence;
        const failure = callFailureOf(error);
        if (failure) result.failure = failure;
        retryable = isInfrastructureError(error) && !result.critical && !forbidden;
      } finally {
        clearTimeout(timer);
        const unanswered = unansweredCallsOf(liveCalls);
        if (unanswered) result.unansweredCalls = unanswered;
        abort.abort();
        for (const cleanup of cleanups.reverse())
          try {
            await cleanup();
          } catch (error) {
            markError(error);
          }
      }
      try {
        await options.finalize?.(result);
      } catch (error) {
        markError(error);
      }
      attempts.push(result);
      // Another worker can block the case while this attempt cleans up or saves its evidence.
      if (!retryable || blocked || options.signal?.aborted) break;
    }
    outcomes.push(trialOutcome(trial, attempts));
  }
  async function worker() {
    while (next <= trials && !blocked && !options.signal?.aborted) await execute(next++);
  }
  await Promise.all(Array.from({ length: Math.min(trials, concurrency) }, worker));
  // Unscheduled trials have no environment, so they skip setup, cleanup and finalization.
  if (blocked && !options.signal?.aborted) {
    while (next <= trials) {
      const attempt: Attempt = {
        trialId: randomUUID(),
        verdict: 'error',
        critical: false,
        error: blocked,
        configurationError: true,
        cleanupErrors: [],
        records: [],
        findings: [],
        artifacts: [],
      };
      outcomes.push(trialOutcome(next++, [attempt]));
    }
  }
  return aggregate(
    outcomes.sort((a, b) => a.trial - b.trial),
    trials,
    minPassRate,
  );
}
