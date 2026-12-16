// A judge is a named evaluator plus the instructions and rubric that fit it to one agent and task.
// It wraps any Evaluator: it adds its instructions to the brief and stamps its identity on findings,
// so providers never need to know about judges.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Criterion, EvaluationContext, EvaluationFinding, Evaluator } from './evaluation.js';
import { criterionSchema } from './evaluation-schema.js';
import { unbudgetedModelCall } from './internal.js';
import { fingerprint, snapshot, type Execution } from './records.js';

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
}

export interface Judge<R extends Rubric = Rubric> extends Evaluator {
  readonly name: string;
  /** The instructions text, read from disk when they were given as a URL. */
  readonly instructions?: string;
  readonly rubric: Readonly<R>;
}

const judges = new WeakSet<Evaluator>();

function readInstructions(name: string, source: string | URL) {
  let content: string;
  if (typeof source === 'string') content = source;
  else if (source.protocol !== 'file:')
    throw Error(`Instructions for judge ${name} must be text or a file: URL, not ${source.protocol}`);
  else
    try {
      content = readFileSync(fileURLToPath(source), 'utf8');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw Error(`Could not read instructions for judge ${name}: ${reason}`, { cause: error });
    }
  if (!content.trim()) throw Error(`Instructions for judge ${name} are empty.`);
  return content.trim();
}

export function defineJudge<R extends Rubric = Record<never, Criterion>>(options: JudgeOptions<R>): Judge<R> {
  const name = options?.name;
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name))
    throw Error('A judge name uses letters, digits, ".", "_" and "-", up to 100 characters.');
  const inner = options.evaluator;
  if (typeof inner?.evaluate !== 'function') throw Error(`Judge ${name} needs an evaluator.`);
  if (judges.has(inner)) throw Error(`Judge ${name} can't wrap another judge.`);
  const instructions =
    options.instructions === undefined ? undefined : readInstructions(name, options.instructions);
  const rubric = Object.freeze(
    Object.fromEntries(
      Object.entries(options.rubric ?? {}).map(([key, entry]) => {
        const parsed = criterionSchema.safeParse(entry);
        if (!parsed.success) throw Error(`Rubric entry ${key} of judge ${name}: ${parsed.error.message}`);
        return [key, snapshot(parsed.data)];
      }),
    ),
  ) as Readonly<R>;
  const judge: Judge<R> = Object.freeze({
    name,
    instructions,
    rubric,
    budgetAware: inner.budgetAware,
    async evaluate(evidence: Execution, criterion: Criterion, context?: EvaluationContext) {
      const briefed: EvaluationContext = {
        ...(context ?? { modelCall: unbudgetedModelCall }),
        brief: Object.freeze({ ...context?.brief, ...(instructions ? { instructions } : {}) }),
      };
      const finding = await inner.evaluate(evidence, criterion, briefed);
      // A malformed finding is rejected by evaluate(); null keeps the hash from failing first.
      const { provider = null, model = null } = finding.evaluator ?? {};
      const hash = fingerprint({ instructions: instructions ?? null, criterion, provider, model });
      return { ...finding, judge: { name, hash } } satisfies EvaluationFinding;
    },
  });
  judges.add(judge);
  return judge;
}
