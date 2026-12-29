// The judge case file: one JSON case per line, each a saved output with the verdict a judge should give.
// This module only reads, checks and writes the file; judge-tests.ts decides what to do with it.
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Criterion } from './evaluation.js';
import { criterionSchema, text, verdictSchema } from './evaluation-schema.js';
import { loadExecution, parseExecutions } from './artifacts.js';
import {
  caseContentHash,
  conflictBetween,
  conflictMessage,
  rememberPosition,
  withPositionOf,
  type JudgeCaseConflict,
} from './judge-case-conflicts.js';
import type { AnyJudge } from './judge-shape.js';
import { providerSchema } from './providers/names.js';
import { fingerprint, errorMessage, type Execution } from './records.js';
import { syntheticRecord } from './synthetic.js';

const toolCallSchema = z.strictObject({
  name: text,
  input: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: text.optional(),
});

const reviewDecisionSchema = z.enum(['pass', 'fail', 'ambiguous']);

/** Why a case's current review decision rules out scoring it, or undefined when nothing conflicts. */
function reviewConflict(item: {
  id: string;
  expected: string;
  reviewed?: boolean;
  reviewDecision?: z.infer<typeof reviewDecisionSchema>;
}) {
  const { id, expected, reviewed, reviewDecision } = item;
  if (!reviewed || reviewDecision === undefined || reviewDecision === expected) return undefined;
  const ambiguous = reviewDecision === 'ambiguous';
  const conflict = ambiguous
    ? `"ambiguous" conflicts with reviewed true in case ${id}`
    : `"${reviewDecision}" conflicts with expected "${expected}" in reviewed case ${id}`;
  // No decision matches an inconclusive verdict, so a case that is settled as inconclusive has none.
  if (expected === 'inconclusive')
    return `${conflict}. Remove reviewDecision if inconclusive is the final verdict, or set reviewed to false`;
  return ambiguous
    ? `${conflict}. Set reviewed to false, or resolve the case and update reviewDecision`
    : `${conflict}. Make them agree, or set reviewed to false`;
}

const caseSchema = z
  .strictObject({
    /** Names the case's test. Stable across runs, so reports and baselines can match it. */
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'use letters, digits, ".", "_" and "-"'),
    /** A rubric key on the judge, or an inline criterion. */
    criterion: z.union([text, criterionSchema]),
    /** What the test asked the agent to do. Given to the judge like a test's `task` option. */
    task: text.optional(),
    input: z.unknown().optional(),
    output: z.unknown().optional(),
    toolCalls: z.array(toolCallSchema).optional(),
    /** A saved execution artifact, relative to the case file. */
    record: text.optional(),
    expected: verdictSchema,
    /** Only reviewed cases run in `test.judge`. */
    reviewed: z.boolean().optional(),
    // The next four were written by `circuit review` before 0.25.0, and are optional.
    proposal: verdictSchema.optional(),
    /** The reviewer's current decision. A reviewed case can't have one that disagrees with `expected`. */
    reviewDecision: reviewDecisionSchema.optional(),
    /** The reviewer's first decision, kept as history. It may disagree with everything else. */
    firstReviewDecision: reviewDecisionSchema.optional(),
    reviewNote: z.string().optional(),
    origin: z.enum(['hand', 'recording', 'generated']).optional(),
    /** For generated cases: the model that wrote it and a hash of the prompt it got. `circuit generate` wrote it before 0.24.0. */
    generator: z
      .strictObject({ provider: providerSchema, model: text, promptHash: z.string().regex(/^[a-f0-9]{64}$/) })
      .optional(),
    /** What changed from the seed, in a line. Generated cases have one. */
    note: text.optional(),
  })
  .superRefine((value, ctx) => {
    const short = value.output !== undefined;
    if (short === (value.record !== undefined))
      ctx.addIssue({ code: 'custom', message: 'give either output (with input) or record, not both' });
    if (short && value.input === undefined)
      ctx.addIssue({ code: 'custom', message: 'a case with output also needs input' });
    if (!short && (value.input !== undefined || value.toolCalls !== undefined))
      ctx.addIssue({ code: 'custom', message: 'input and toolCalls go with output, not record' });
    const conflict = reviewConflict(value);
    if (conflict) ctx.addIssue({ code: 'custom', path: ['reviewDecision'], message: conflict });
  });

export type JudgeCase = z.infer<typeof caseSchema>;

/** Where a judge's cases live when nothing else is said: `judges/<name>/cases.jsonl` under `root`. */
export function defaultCaseFile(judgeName: string, root = process.cwd()) {
  return join(root, 'judges', judgeName, 'cases.jsonl');
}

/** Checks one case, as written in a file or built in code. */
export function parseJudgeCase(value: unknown): JudgeCase {
  return caseSchema.parse(value);
}

function describe(error: unknown) {
  if (error instanceof z.ZodError)
    return error.issues
      .map((issue) => (issue.path.length ? issue.path.join('.') + ' ' : '') + issue.message)
      .join(', ');
  return errorMessage(error);
}

/** Parses case file text into cases. Errors name the file and line. IDs must be unique. */
export function parseJudgeCases(content: string, source = 'cases'): JudgeCase[] {
  const cases: JudgeCase[] = [];
  const ids = new Set<string>();
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const where = `${source} line ${index + 1}`;
    let parsed: JudgeCase;
    try {
      parsed = parseJudgeCase(JSON.parse(raw));
    } catch (error) {
      throw Error(`${where}: ${describe(error)}`, { cause: error });
    }
    if (ids.has(parsed.id)) throw Error(`${where}: duplicate case id ${parsed.id}`);
    ids.add(parsed.id);
    rememberPosition(parsed, source, index + 1);
    cases.push(parsed);
  }
  return cases;
}

/** Reads a case file. A missing file has no cases. */
export function readJudgeCases(path: string): JudgeCase[] {
  return existsSync(path) ? parseJudgeCases(readFileSync(path, 'utf8'), path) : [];
}

/**
 * A generated case's ID comes from its content, so it can clash with a case a person has since
 * edited. It gets a suffix (`gen-abc123-2`). Any other clash is a mistake in the caller's IDs.
 */
function freeId(item: JudgeCase, ids: ReadonlySet<string>, path: string) {
  if (item.origin !== 'generated') throw Error(`${path} already has a case with id ${item.id}.`);
  let n = 2;
  while (ids.has(`${item.id}-${n}`)) n++;
  return `${item.id}-${n}`;
}

export interface AppendJudgeCasesOptions {
  /**
   * Called for a case that was skipped because its content is already there, but only with other verdicts.
   * The skipped case comes last in `cases`. By default it's a process warning.
   */
  onConflict?: (conflict: JudgeCaseConflict) => void;
}

/** Says that a label wasn't saved, and why. The skipped case is the last one in the conflict. */
function warnAboutSkipped(path: string, conflict: JudgeCaseConflict) {
  process.emitWarning(`${path}: skipped judge case ${conflict.cases.at(-1)!.id}. ${conflictMessage(conflict)}`);
}

/**
 * Adds cases to the end of a file. A case whose content is already in the file is skipped, and
 * existing lines are never touched. Returns the cases that were added, with any new IDs.
 */
export async function appendJudgeCases(
  path: string,
  additions: readonly JudgeCase[],
  { onConflict = (conflict) => warnAboutSkipped(path, conflict) }: AppendJudgeCasesOptions = {},
) {
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const existing = parseJudgeCases(before, path);
  const byContent = new Map<string, JudgeCase[]>();
  const remember = (item: JudgeCase, hash = caseContentHash(item, path)) =>
    byContent.set(hash, [...(byContent.get(hash) ?? []), item]);
  for (const item of existing) remember(item);
  const ids = new Set(existing.map((item) => item.id));
  const added: JudgeCase[] = [];
  const conflicts: JudgeCaseConflict[] = [];
  for (const original of additions) {
    const item = parseJudgeCase(original);
    const hash = caseContentHash(item, path);
    const same = byContent.get(hash);
    if (same) {
      // With several labels in the file, a copy of any of them is only a copy.
      const conflict = same.some(({ expected }) => expected === item.expected)
        ? undefined
        : conflictBetween([...same, withPositionOf(original, item)]);
      if (conflict) conflicts.push(conflict);
      continue;
    }
    const id = ids.has(item.id) ? freeId(item, ids, path) : item.id;
    ids.add(id);
    // Parsed again, because a suffix can make an ID too long.
    const addition = id === item.id ? item : parseJudgeCase({ ...item, id });
    // Only the remembered copy has the old position: the returned case now belongs to this file.
    remember(withPositionOf(original, addition), hash);
    added.push(addition);
  }
  // After the loop, so that a call that throws reports nothing.
  for (const conflict of conflicts) onConflict(conflict);
  if (!added.length) return added;
  await mkdir(dirname(path), { recursive: true });
  const separator = before && !before.endsWith('\n') ? '\n' : '';
  await appendFile(path, separator + added.map((item) => JSON.stringify(item) + '\n').join(''), 'utf8');
  return added;
}

/** The criterion a case points at: a rubric key on the judge, or the inline criterion. */
export function caseRequirement(judge: AnyJudge, item: JudgeCase): Criterion {
  if (typeof item.criterion !== 'string') return item.criterion;
  // Every object also inherits keys, such as `constructor`.
  if (!Object.hasOwn(judge.rubric, item.criterion))
    throw Error(`Case ${item.id}: judge ${judge.name} has no rubric entry ${item.criterion}.`);
  return judge.rubric[item.criterion]!;
}

export function caseRecordHash(item: JudgeCase, caseFile: string) {
  if (item.record === undefined) return undefined;
  const path = resolve(dirname(caseFile), item.record);
  const records = parseExecutions(path, readFileSync(path, 'utf8'));
  if (records.length !== 1) throw Error('Expected one execution. Use loadExecutions for multiple records.');
  return fingerprint(records[0]);
}

/** The record a case points at: a saved artifact beside the case file, or a synthetic one. */
export async function caseRecord(item: JudgeCase, caseFile: string): Promise<Execution> {
  if (item.record !== undefined) return loadExecution(resolve(dirname(caseFile), item.record));
  return syntheticRecord({ id: item.id, input: item.input, output: item.output, toolCalls: item.toolCalls });
}
