// A judge is a named evaluator plus the instructions and rubric that fit it to one agent and task.
// It wraps any Evaluator: it adds its instructions to the brief and stamps its identity on findings,
// so providers never need to know about judges. A judge can name an appeals judge; evaluate() runs
// appeals, since it owns budgets and verdict checks.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Criterion, EvaluationContext, EvaluationFinding, Evaluator } from './evaluation.js';
import { criterionSchema } from './evaluation-schema.js';
import { unbudgetedModelCall } from './internal.js';
import { appealOf, isJudge, registerJudge, type AppealSettings } from './judge-registry.js';
import { errorMessage, fingerprint, snapshot, type Execution } from './records.js';
import { briefWithInstructions } from './judge-protocol.js';
import { NoVerdictError } from './unusable-reply.js';

/** Named criteria. Each one is a `Criterion`, usually with `passWhen` and `failWhen`. */
export type Rubric = Record<string, Criterion>;

export interface JudgeOptions<R extends Rubric> {
  /** Unique in the project. Letters, digits, `.`, `_` and `-`, up to 100 characters. */
  name: string;
  /** The model that gives the verdict. Any evaluator except another judge. */
  evaluator: Evaluator;
  /** Who the agent is and what good output looks like. A `file:` URL is read from disk. */
  instructions?: string | URL;
  /** Named criteria, available as `judge.rubric.<key>`. */
  rubric?: R;
  /** The appeals judge: it re-checks each inconclusive verdict blind, and its verdict is final. */
  appeal?: AppealsJudge;
}

/** Any evaluator, or a judge without its own appeal. There's no appeal of an appeal. */
export type AppealsJudge = Evaluator & { readonly appeal?: undefined };

export interface Judge<R extends Rubric = Rubric> extends Evaluator {
  readonly name: string;
  /** The instructions text, read from disk when they were given as a URL. */
  readonly instructions?: string;
  readonly rubric: Readonly<R>;
  readonly appeal?: undefined;
}

/** A judge with an appeals judge. It can't be another judge's appeals judge. */
export interface AppealingJudge<R extends Rubric = Rubric> extends Omit<Judge<R>, 'appeal'> {
  readonly appeal: AppealsJudge;
}

function appealSettings(name: string, judge: AppealsJudge, instructions?: string): AppealSettings {
  if (typeof judge?.evaluate !== 'function')
    throw Error(`The appeal of judge ${name} must be an evaluator or a judge.`);
  if (appealOf(judge)) throw Error(`Judge ${name} can't appeal to a judge that has its own appeal.`);
  return Object.freeze({ judge, instructions });
}

/**
 * What identifies an appeals judge before any appeal runs: its model, and its name and instructions
 * when it's a judge. It's part of the first judge's hash, so a baseline
 * notices a changed appeals judge whether or not a run happened to appeal anything. An appeals
 * evaluator that is neither a judge nor a provider evaluator counts only through its `identity`,
 * so a custom one without it can be replaced without changing the hash.
 */
function appealIdentity(appeal: AppealSettings) {
  const judge = appeal.judge as Partial<Judge>;
  return {
    identity: appeal.judge.identity ?? null,
    judge: isJudge(appeal.judge) ? { name: judge.name ?? null, instructions: judge.instructions ?? null } : null,
  };
}

function readInstructions(name: string, source: string | URL) {
  let content: string;
  if (typeof source === 'string') content = source;
  else if (source.protocol !== 'file:')
    throw Error(`Instructions for judge ${name} must be text or a file: URL, not ${source.protocol}`);
  else
    try {
      content = readFileSync(fileURLToPath(source), 'utf8');
    } catch (error) {
      const reason = errorMessage(error);
      throw Error(`Could not read instructions for judge ${name}: ${reason}`, { cause: error });
    }
  if (!content.trim()) throw Error(`Instructions for judge ${name} are empty.`);
  return content.trim();
}

export function defineJudge<R extends Rubric = Record<never, Criterion>>(
  options: JudgeOptions<R> & { appeal: AppealsJudge },
): AppealingJudge<R>;
export function defineJudge<R extends Rubric = Record<never, Criterion>>(options: JudgeOptions<R>): Judge<R>;
export function defineJudge<R extends Rubric>(options: JudgeOptions<R>): Judge<R> | AppealingJudge<R> {
  const name = options?.name;
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name))
    throw Error('A judge name uses letters, digits, ".", "_" and "-", up to 100 characters.');
  const inner = options.evaluator;
  if (typeof inner?.evaluate !== 'function') throw Error(`Judge ${name} needs an evaluator.`);
  if (isJudge(inner)) throw Error(`Judge ${name} can't wrap another judge.`);
  const instructions = options.instructions === undefined ? undefined : readInstructions(name, options.instructions);
  const appeal = options.appeal === undefined ? undefined : appealSettings(name, options.appeal, instructions);
  // Without an appeal the hash is what it was before 0.7.0, so baselines of such judges still match.
  const appealKey = appeal === undefined ? {} : { appeal: appealIdentity(appeal) };
  const rubric = Object.freeze(
    Object.fromEntries(
      Object.entries(options.rubric ?? {}).map(([key, entry]) => {
        const parsed = criterionSchema.safeParse(entry);
        if (!parsed.success) throw Error(`Rubric entry ${key} of judge ${name}: ${parsed.error.message}`);
        return [key, snapshot(parsed.data)];
      }),
    ),
  ) as Readonly<R>;
  const judge = Object.freeze({
    name,
    instructions,
    rubric,
    appeal: options.appeal,
    budgetAware: inner.budgetAware,
    identity: inner.identity,
    async evaluate(evidence: Execution, criterion: Criterion, context?: EvaluationContext) {
      const briefed: EvaluationContext = {
        ...(context ?? { modelCall: unbudgetedModelCall }),
        brief: briefWithInstructions(context?.brief, instructions),
      };
      const named = (finding: EvaluationFinding): EvaluationFinding => {
        // A malformed finding is rejected by evaluate(); null keeps the hash from failing first.
        const { provider = null, model = null } = finding.evaluator ?? {};
        const hash = fingerprint({
          instructions: instructions ?? null,
          criterion,
          provider,
          model,
          ...(inner.identity?.settingsHash && { settingsHash: inner.identity.settingsHash }),
          ...appealKey,
        });
        return { ...finding, judge: { name, hash } };
      };
      try {
        return named(await inner.evaluate(evidence, criterion, briefed));
      } catch (error) {
        throw error instanceof NoVerdictError ? new NoVerdictError(named(error.finding)) : error;
      }
    },
  });
  registerJudge(judge, appeal);
  return judge as Judge<R> | AppealingJudge<R>;
}
