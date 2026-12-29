import { assertionScope } from './assertion-scope.js';
import { hasMask, redactRecord } from './redaction.js';
import { BudgetBlockedError, countedCost, type RunBudget } from './run-budget.js';
import type { z } from 'zod';
import type { MaybePromise } from './controllers.js';
import { safeEvidence } from './artifacts.js';
import type { Redaction } from './redaction.js';
import { citedIn, fingerprint, snapshot, type Execution } from './records.js';
import { criterionSchema, evaluatorFindingSchema, type findingSchema, text } from './evaluation-schema.js';
import { AppealError, decided, skipped } from './appeals.js';
import { appealOf } from './judge-registry.js';
import { briefWithInstructions } from './judge-protocol.js';
import { DEFAULT_JUDGE_CONCURRENCY, mapConcurrently } from './concurrency.js';
import { isNoVerdictFinding, markNoVerdict, NoVerdictError, UnusableReplyError } from './unusable-reply.js';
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
  /**
   * Runs one model call and counts it in the run budget. `maximum` is the highest cost of the call. It is
   * what the call counts as when it reports no `cost`.
   */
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
  settingsHash?: string;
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
  evaluate(evidence: Execution, criterion: Criterion, context?: EvaluationContext): Promise<EvaluationFinding>;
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
  /** The run budget that evaluator model calls count against. Circuit tests set it. */
  budget?: RunBudget;
}
/** The test's task, checked and redacted like everything else the judge sees. */
function briefFor(task: string | undefined, options?: Redaction): Readonly<JudgeBrief> {
  if (task === undefined) return Object.freeze({});
  if (typeof task !== 'string' || !task.trim()) throw Error('A test task must be non-empty text.');
  return Object.freeze({ task: text.parse(redactRecord(task, options)) });
}
/** Adds what the evaluator got as the task, for reports. The text itself stays out. */
export function withTask(finding: EvaluationFinding, task: string | undefined, options?: Redaction): EvaluationFinding {
  const sent = briefFor(task, options).task;
  const taskFingerprint =
    sent === undefined
      ? { hash: null }
      : { hash: fingerprint(sent), ...(hasMask(sent) && { redacted: true as const }) };
  return { ...finding, taskFingerprint };
}
export async function evaluate(
  execution: Execution,
  criterion: string | Criterion,
  evaluator: Evaluator,
  options?: Redaction,
  scope: EvaluationScope = {},
): Promise<EvaluationFinding> {
  const trial = assertionScope.getStore();
  if (trial?.evaluationEnabled === false) throw Error('Evaluation is disabled.');
  if (trial?.redaction && options !== trial.redaction)
    options = {
      keys: [...(trial.redaction.keys ?? []), ...(options?.keys ?? [])],
      secrets: [...(trial.redaction.secrets ?? []), ...(options?.secrets ?? [])],
    };
  const requirement = snapshot(
    criterionSchema.parse(redactRecord(typeof criterion === 'string' ? { criterion } : criterion, options)),
  );
  if (typeof evaluator?.evaluate !== 'function') throw Error('An explicit evaluator is required.');
  const budget = trial?.runBudget ?? scope.budget;
  const task = scope.task ?? trial?.task;
  const signal =
    trial?.signal && scope.signal && trial.signal !== scope.signal
      ? AbortSignal.any([trial.signal, scope.signal])
      : (trial?.signal ?? scope.signal);
  const brief = briefFor(task, options);
  const packet = safeEvidence(execution, options);
  const ask = (judge: Evaluator, judgeBrief: Readonly<JudgeBrief>) =>
    consult(judge, { packet, requirement, brief: judgeBrief, budget, signal, options });

  const first = await ask(evaluator, brief);
  if ('blocked' in first) return budgetVerdict(first.blocked, requirement, packet, options);
  const appeal = appealOf(evaluator);
  if (!appeal || first.finding.verdict !== 'inconclusive') return first.finding;
  let second: Consultation;
  try {
    second = await ask(appeal.judge, briefWithInstructions(brief, appeal.instructions));
  } catch (error) {
    throw new AppealError(first.finding, error);
  }
  // The verdict that stands decides whether the requirement got one at all.
  const [last, result] =
    'blocked' in second
      ? [first.finding, skipped(first.finding)]
      : [second.finding, decided(first.finding, second.finding)];
  return isNoVerdictFinding(last) ? markNoVerdict(result) : result;
}

interface EvaluationRequest {
  packet: Execution;
  requirement: Criterion;
  brief: Readonly<JudgeBrief>;
  budget?: RunBudget;
  signal?: AbortSignal;
  options?: Redaction;
}
type Consultation = { finding: EvaluationFinding } | { blocked: BudgetBlockedError };

/** Decides whether one evaluator's model calls may still start. */
function callGate(signal?: AbortSignal) {
  let closed = false;
  return {
    assertOpen() {
      if (closed) throw Error('Evaluation has ended');
      signal?.throwIfAborted();
    },
    close() {
      closed = true;
    },
  };
}

/** Runs one evaluator with a budget-tracked context and checks its finding. */
async function consult(evaluator: Evaluator, request: EvaluationRequest): Promise<Consultation> {
  const { packet, requirement, brief, budget, signal, options } = request;
  const gate = callGate(signal);
  let blocked: BudgetBlockedError | undefined;
  let budgetFailure: unknown;
  let pendingCalls = 0;
  const onBudget = async (use: () => MaybePromise<void>) => {
    try {
      await use();
    } catch (error) {
      if (error instanceof BudgetBlockedError) blocked = error;
      else budgetFailure = error;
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
        if (!budget) return (await call()).value;
        await onBudget(() => budget.start());
        // The trial can end while the budget answers.
        gate.assertOpen();
        const reply = await call();
        await onBudget(() => budget.charge(countedCost(reply.cost, maximum)));
        return reply.value;
      } finally {
        pendingCalls--;
      }
    },
  };
  const noVerdict = (finding: EvaluationFinding) => ({
    finding: markNoVerdict(checked(finding, requirement, packet, options)),
  });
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
    if (error instanceof NoVerdictError) return noVerdict(error.finding);
    if (!(error instanceof BudgetBlockedError)) throw error;
    return { blocked: error };
  }
  try {
    return { finding: checked(evaluated, requirement, packet, options) };
  } catch (error) {
    if (!(error instanceof UnusableReplyError)) throw error;
    // Only the citations were wrong; checked() has accepted the shape of the finding.
    return noVerdict({
      ...(evaluated as EvaluationFinding),
      verdict: 'inconclusive',
      explanation: error.message,
      evidence: [],
    });
  }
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
  requirement: Criterion,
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

/** True when `source` holds the excerpt: inside one of its texts, as people read it, or in its JSON. */
function quotes(source: unknown, excerpt: string): boolean {
  const inText = (value: unknown): boolean =>
    typeof value === 'string'
      ? value.includes(excerpt)
      : !!value && typeof value === 'object' && Object.values(value).some(inText);
  return inText(source) || JSON.stringify(source).includes(excerpt);
}

/**
 * Circuit doesn't take a judge's word for it: citations, criterion and required actions are checked.
 * A citation that doesn't hold throws an `UnusableReplyError`; a finding of the wrong shape, or for
 * another criterion, is a mistake in the evaluator's code and throws a plain error.
 */
function checked(
  evaluated: unknown,
  requirement: Criterion,
  packet: Execution,
  options?: Redaction,
): EvaluationFinding {
  const result = evaluatorFindingSchema.parse(redactRecord(evaluated, options));
  if (result.criterion !== requirement.criterion) throw Error('Evaluator returned a different criterion.');
  // A citation can name an event or a state entry; only events can establish an action below.
  const cited = result.evidence.map((ref) => {
    const found = citedIn(packet, ref.eventId);
    if (!found) throw new UnusableReplyError(`Evaluator cited nonexistent evidence: "${ref.eventId}".`);
    const source = 'event' in found ? found.event : found.state;
    if (ref.excerpt && !quotes(source, ref.excerpt))
      throw new UnusableReplyError(
        `Evaluator excerpt does not match evidence "${ref.eventId}": ${JSON.stringify(ref.excerpt)}.`,
      );
    return found;
  });
  const events = cited.flatMap((found) => ('event' in found ? [found.event] : []));
  if (result.verdict !== 'inconclusive' && !cited.length)
    throw new UnusableReplyError('Evaluator must cite evidence for a pass or fail.');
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
/** Evaluates each requirement on its own, `concurrency` at a time. Rejects with the first failure. */
export async function evaluateRequirements(
  record: Execution,
  requirements: (string | Criterion)[],
  evaluator: Evaluator,
  options?: Redaction,
  { concurrency = DEFAULT_JUDGE_CONCURRENCY, ...scope }: EvaluationScope & { concurrency?: number } = {},
) {
  return mapConcurrently(requirements, concurrency, (c) => evaluate(record, c, evaluator, options, scope));
}
