import { redactRecord } from './redaction.js';
import { randomUUID } from 'node:crypto';
import { budgetRequest, type BudgetEndpoint } from './run-budget-ipc.js';
import { BudgetBlockedError } from './run-budget.js';
import type { z } from 'zod';
import { safeEvidence } from './artifacts.js';
import type { Redaction } from './redaction.js';
import { citedIn, fingerprint, snapshot, type Execution } from './records.js';
import { criterionSchema, evaluatorFindingSchema, findingSchema, text } from './evaluation-schema.js';
import { AppealError, appealRate, decided, picked, skipped } from './appeals.js';
import { appealOf } from './judge-registry.js';
import { briefWithInstructions } from './judge-protocol.js';
export type Criterion = z.infer<typeof criterionSchema>;
export type EvaluationFinding = z.infer<typeof findingSchema>;
/** The test author's context for a model judge, beyond the criterion itself. */
export interface JudgeBrief {
  /** The judge's own instructions: who the agent is and what good output looks like. */
  instructions?: string;
  /** What the test asked the agent to do, from the test's `task` option. */
  task?: string;
}
export interface EvaluationContext {
  modelCall<T>(
    call: () => Promise<{ value: T; cost?: number; source?: 'provider' | 'estimate' }>,
    maximum?: number,
  ): Promise<T>;
  /** Context from the test author. Model judges put it in their prompt; others may ignore it. */
  brief?: Readonly<JudgeBrief>;
  /** Aborts when the trial ends or times out. Pass it to anything slow, so a judge stops spending. */
  signal?: AbortSignal;
}
/** Which model gives an evaluator's verdicts, known before it runs. */
export interface EvaluatorIdentity {
  provider: string;
  model: string;
}
export interface Evaluator {
  /** Declare that all model calls use the supplied context, or that evaluation is local. */
  budgetAware?: boolean;
  /**
   * Which model gives the verdicts. Provider evaluators set it. As an appeals judge, it's part of the
   * first judge's identity, so a baseline notices when the appeals judge changes.
   */
  readonly identity?: Readonly<EvaluatorIdentity>;
  evaluate(
    evidence: Execution,
    criterion: Criterion,
    context?: EvaluationContext,
  ): Promise<EvaluationFinding>;
}
/** What a Circuit test supplies to an evaluation beyond the record and the criterion. */
export interface EvaluationScope {
  /** What the test asked the agent to do. Passed to the evaluator in `context.brief`. */
  task?: string;
  /**
   * Passed to the evaluator, and no model call starts once it aborts. The built-in judges cancel their
   * request on it; a custom evaluator has to use it itself. Circuit tests pass the trial's signal.
   */
  signal?: AbortSignal;
  /** The run's `maxAppeals` counter. Circuit tests set it when the CLI coordinates the run. */
  appeals?: { endpoint: BudgetEndpoint; generation: string };
  /** The run budget that evaluator model calls count against. Circuit tests set it. */
  budget?: {
    endpoint: BudgetEndpoint;
    generation: string;
    enforcement?: 'hard' | 'soft';
    session?: { assertActive(): void };
  };
}
/** Before 0.3 the fifth argument was the run budget itself. That form still works. */
function scopeOf(scope: EvaluationScope | EvaluationScope['budget']): EvaluationScope {
  return scope && 'endpoint' in scope ? { budget: scope } : (scope ?? {});
}
/** The test's task, checked and redacted like everything else the judge sees. */
function briefFor(task: string | undefined, options?: Redaction): Readonly<JudgeBrief> {
  if (task === undefined) return Object.freeze({});
  if (typeof task !== 'string' || !task.trim()) throw Error('A test task must be non-empty text.');
  return Object.freeze({ task: text.parse(redactRecord(task, options)) });
}
export async function evaluate(
  execution: Execution,
  criterion: string | Criterion,
  evaluator: Evaluator,
  options?: Redaction,
  scope?: EvaluationScope | EvaluationScope['budget'],
): Promise<EvaluationFinding> {
  const { appealSample, ...requirement } = snapshot(
    criterionSchema.parse(redactRecord(typeof criterion === 'string' ? { criterion } : criterion, options)),
  );
  if (typeof evaluator?.evaluate !== 'function') throw Error('An explicit evaluator is required.');
  const { budget, task, appeals, signal } = scopeOf(scope);
  const appeal = appealOf(evaluator);
  if (appealSample && !appeal) throw Error('appealSample needs a judge with an appeal.');
  const brief = briefFor(task, options);
  const packet = safeEvidence(execution, options);
  const ask = (judge: Evaluator, judgeBrief: Readonly<JudgeBrief>, onNeverStarted?: () => Promise<void>) =>
    consult(judge, { execution, packet, requirement, brief: judgeBrief, budget, signal, onNeverStarted, options });

  const first = await ask(evaluator, brief);
  if ('blocked' in first) return budgetVerdict(first.blocked, requirement, packet, options);
  if (!appeal) return first.finding;
  const rate = appealRate(appealSample ?? appeal.sample, first.finding.verdict);
  if (!picked(rate)) return first.finding;
  // No slot is taken for an appeal that can no longer start.
  if (signal?.aborted) throw new AppealError(first.finding, signal.reason);
  const slot = appealSlot(appeals);
  if (!(await slot.take())) return skipped(first.finding, rate, 'max-appeals');
  const appealBrief = briefWithInstructions(brief, appeal.instructions);
  let second: Consultation;
  try {
    second = await ask(appeal.judge, appealBrief, slot.giveBack);
  } catch (error) {
    throw new AppealError(first.finding, error);
  }
  if ('blocked' in second) {
    // The call never started, so it doesn't use up one of maxAppeals.
    await slot.giveBack();
    return skipped(first.finding, rate, 'budget');
  }
  return decided(first.finding, second.finding, rate);
}

/** One of the run's `maxAppeals`. Given back at most once, when its call never started. */
function appealSlot(appeals: EvaluationScope['appeals']) {
  let held = false;
  const request = ({ endpoint, generation }: NonNullable<typeof appeals>, action: 'appeal' | 'release-appeal') =>
    budgetRequest(endpoint, { action, generation });
  return {
    /** False when the run has no appeal left. */
    async take() {
      if (!appeals) return true;
      held = !!(await request(appeals, 'appeal')).admitted;
      return held;
    },
    async giveBack() {
      if (!appeals || !held) return;
      held = false;
      await request(appeals, 'release-appeal');
    },
  };
}
type Requirement = Omit<Criterion, 'appealSample'>;
interface EvaluationRequest {
  execution: Execution;
  packet: Execution;
  requirement: Requirement;
  brief: Readonly<JudgeBrief>;
  budget?: EvaluationScope['budget'];
  signal?: AbortSignal;
  /** Called when the signal aborted before this evaluator started any call. */
  onNeverStarted?: () => Promise<void>;
  options?: Redaction;
}
type Consultation = { finding: EvaluationFinding } | { blocked: BudgetBlockedError };

/** Decides whether one evaluator's model calls may still start, and remembers whether any did. */
function callGate(signal?: AbortSignal) {
  let closed = false,
    started = false,
    refused = false;
  return {
    assertOpen() {
      if (closed) throw Error('Evaluation has ended');
      refused ||= !!signal?.aborted;
      signal?.throwIfAborted();
    },
    start() {
      started = true;
    },
    /** True when the signal's abort stopped every call this evaluator tried to make. */
    neverStarted: () => refused && !started,
    close() {
      closed = true;
    },
  };
}

/** Runs one evaluator with a budget-tracked context and checks its finding. */
async function consult(evaluator: Evaluator, request: EvaluationRequest): Promise<Consultation> {
  const { execution, packet, requirement, brief, budget, signal, options } = request;
  const gate = callGate(signal);
  let blocked: BudgetBlockedError | undefined;
  let budgetFailure: unknown;
  let pendingCalls = 0;
  const budgetOperation = async (endpoint: BudgetEndpoint, command: Parameters<typeof budgetRequest>[1]) => {
    try {
      return await budgetRequest(endpoint, command);
    } catch (error) {
      if (error instanceof BudgetBlockedError) blocked = error;
      else budgetFailure = error;
      throw error;
    }
  };
  // A call can close while the coordinator answers. Nothing was sent, so release its reservation.
  const openOrRelease = async (endpoint: BudgetEndpoint, release: Parameters<typeof budgetRequest>[1]) => {
    try {
      gate.assertOpen();
    } catch (error) {
      await budgetOperation(endpoint, release);
      throw error;
    }
  };
  const context: EvaluationContext = {
    brief,
    signal,
    async modelCall(call, maximum) {
      gate.assertOpen();
      pendingCalls++;
      try {
        if (!budget) {
          gate.start();
          return (await call()).value;
        }
        const { endpoint, generation } = budget;
        const id = JSON.stringify({
          run: generation,
          case: execution.testId,
          trial: execution.trial,
          attempt: execution.trialId,
          execution: execution.id,
          category: 'evaluator',
          operation: randomUUID(),
        });
        await budgetOperation(endpoint, {
          action: 'reserve',
          generation,
          id,
          category: 'evaluator',
          maximum,
        });
        await openOrRelease(endpoint, { action: 'cancel', generation, id });
        await budgetOperation(endpoint, { action: 'dispatch', generation, id });
        await openOrRelease(endpoint, { action: 'settle', generation, id, cost: 0 });
        let reply;
        try {
          try {
            budget.session?.assertActive();
          } catch (error) {
            budgetFailure = error;
            throw error;
          }
          gate.start();
          reply = await call();
        } catch (error) {
          await budgetOperation(endpoint, { action: 'settle', generation, id });
          throw error;
        }
        await budgetOperation(endpoint, { action: 'settle', generation, id, cost: reply.cost });
        return reply.value;
      } finally {
        pendingCalls--;
      }
    },
  };
  let evaluated: unknown;
  try {
    gate.assertOpen();
    if (budget && !evaluator.budgetAware)
      throw new BudgetBlockedError('Evaluator must declare budget-aware model dispatch');
    evaluated = await evaluator.evaluate(packet, requirement, context);
    gate.close();
    if (budgetFailure) throw budgetFailure;
    if (blocked) throw blocked;
    if (pendingCalls) throw Error('Evaluator returned with unfinished model calls');
  } catch (error) {
    gate.close();
    if (budgetFailure) throw budgetFailure;
    if (!(error instanceof BudgetBlockedError)) throw error;
    return { blocked: error };
  } finally {
    // The abort is what the caller needs to see, so a failure to tidy up after it stays quiet.
    if (gate.neverStarted()) await request.onNeverStarted?.().catch(() => {});
  }
  return { finding: checked(evaluated, requirement, packet, options) };
}

/** Findings evaluate() made up because the run budget stopped the call. Identity, not a field, marks them. */
const budgetBlocked = new WeakSet<EvaluationFinding>();

/**
 * True when the run budget stopped the evaluator call, so the inconclusive verdict isn't a judge's.
 * Works on the finding evaluate() returned, not on a copy of it.
 */
export function isBudgetBlockedFinding(finding: EvaluationFinding) {
  return budgetBlocked.has(finding);
}

/** A first verdict the budget blocked is inconclusive. */
function budgetVerdict(
  error: BudgetBlockedError,
  requirement: Requirement,
  packet: Execution,
  options?: Redaction,
): EvaluationFinding {
  const finding = checked(
    {
      verdict: 'inconclusive',
      criterion: requirement.criterion,
      explanation: error.message,
      evidence: [],
      evaluator: { provider: 'circuit', model: 'budget' },
    },
    requirement,
    packet,
    options,
  );
  budgetBlocked.add(finding);
  return finding;
}

/** Circuit doesn't take a judge's word for it: citations, criterion and required actions are checked. */
function checked(
  evaluated: unknown,
  requirement: Requirement,
  packet: Execution,
  options?: Redaction,
): EvaluationFinding {
  const result = evaluatorFindingSchema.parse(redactRecord(evaluated, options));
  if (result.criterion !== requirement.criterion) throw Error('Evaluator returned a different criterion.');
  // A citation can name an event or a state entry; only events can establish an action below.
  const cited = result.evidence.map((ref) => {
    const found = citedIn(packet, ref.eventId);
    if (!found) throw Error(`Evaluator cited nonexistent evidence: "${ref.eventId}".`);
    const source = 'event' in found ? found.event : found.state;
    if (ref.excerpt && !JSON.stringify(source).includes(ref.excerpt))
      throw Error('Evaluator excerpt does not match evidence.');
    return found;
  });
  const events = cited.flatMap((found) => ('event' in found ? [found.event] : []));
  if (result.verdict !== 'inconclusive' && !cited.length)
    throw Error('Evaluator must cite evidence for a pass or fail.');
  const actions = requirement.actions ?? [];
  if (
    result.verdict === 'pass' &&
    actions.some((name) => !events.some((e) => e.type === 'tool.succeeded' && e.name === name))
  ) {
    return snapshot({
      ...result,
      verdict: 'inconclusive',
      explanation: 'A required action lacks a cited successful tool operation.',
    });
  }
  return snapshot(result);
}
export async function evaluateRequirements(
  record: Execution,
  requirements: (string | Criterion)[],
  evaluator: Evaluator,
  options?: Redaction,
  scope?: EvaluationScope | EvaluationScope['budget'],
) {
  return Promise.all(requirements.map((c) => evaluate(record, c, evaluator, options, scope)));
}
export interface CalibrationCase {
  id?: string;
  record: Execution;
  requirement: Criterion;
  expected: EvaluationFinding['verdict'];
}

export async function calibrate(cases: CalibrationCase[], evaluator: Evaluator, repeats = 2) {
  if (!Number.isSafeInteger(repeats) || repeats < 1 || !cases.length)
    throw Error('Expected reference cases and positive repeats.');
  const identities = new Set<string>();
  for (const item of cases) {
    const identity = JSON.stringify([
      text.parse(item.id ?? item.record.id),
      text.parse(item.requirement.criterion),
    ]);
    if (identities.has(identity)) throw Error('Duplicate calibration reference and criterion.');
    identities.add(identity);
  }
  const rows = await Promise.all(
    cases.map(async (c) => {
      const results = await Promise.all(
        Array.from({ length: repeats }, () =>
          evaluate(c.record, c.requirement, evaluator).then(
            (f) => ({ verdict: f.verdict, evaluator: f.evaluator }),
            () => ({ verdict: 'error' as const }),
          ),
        ),
      );
      const verdicts = results.map((result) => result.verdict);
      return {
        caseId: c.id ?? c.record.id,
        recordingHash: fingerprint(c.record),
        requirementHash: fingerprint(c.requirement),
        critical: !!c.requirement.critical,
        evaluatorMetadata: results.flatMap((result) => ('evaluator' in result ? [result.evaluator] : [])),
        criterion: c.requirement.criterion,
        expected: c.expected,
        results: verdicts,
        inconsistent: new Set(verdicts).size > 1,
        criticalViolation: !!c.requirement.critical && verdicts.some((r) => r !== c.expected),
      };
    }),
  );
  return {
    rows,
    agreement:
      rows.reduce((sum, row) => sum + row.results.filter((v) => v === row.expected).length, 0) /
      (rows.length * repeats),
    criticalViolations: rows.filter((row) => row.criticalViolation).length,
    inconsistent: rows.filter((row) => row.inconsistent).length,
  };
}
