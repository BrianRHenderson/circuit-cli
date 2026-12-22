// The judge case file: one JSON case per line, each a saved output with the verdict a judge should give.
// This module only reads, checks and writes the file; judge-tests.ts and the CLI decide what to do with it.
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Criterion } from './evaluation.js';
import { criterionSchema, text, verdictSchema } from './evaluation-schema.js';
import { loadExecution } from './artifacts.js';
import type { AnyJudge } from './judge-shape.js';
import { providerSchema } from './providers/names.js';
import { errorMessage, fingerprint, type Execution } from './records.js';
import { syntheticRecord } from './synthetic.js';

const toolCallSchema = z.strictObject({
  name: text,
  input: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: text.optional(),
});

const caseSchema = z
  .strictObject({
    /** Stable across runs, so calibration reports can be compared. */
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
    proposal: verdictSchema.optional(),
    reviewDecision: z.enum(['pass', 'fail', 'ambiguous']).optional(),
    /**
     * The first independent (blind) decision, kept when a later review resolves or changes
     * `reviewDecision`. Absent for cases never reviewed blind, and for older cases whose first
     * decision can't be told from the file.
     */
    firstReviewDecision: z.enum(['pass', 'fail', 'ambiguous']).optional(),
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
  });

export type JudgeCase = z.infer<typeof caseSchema>;
export type JudgeCaseToolCall = z.infer<typeof toolCallSchema>;

/** Where a judge's cases live when nothing else is said: `judges/<name>/cases.jsonl` under `root`. */
export function defaultCaseFile(judgeName: string, root = process.cwd()) {
  return join(root, 'judges', judgeName, 'cases.jsonl');
}

/** Checks one case, as written in a file or built in code. */
export function parseJudgeCase(value: unknown): JudgeCase {
  return caseSchema.parse(value);
}

/** A case and the line it was read from, so rewriting a file leaves untouched lines as they were. */
export interface JudgeCaseLine {
  case: JudgeCase;
  /** The original line. Unset for a new or changed case, which is written as JSON. */
  raw?: string;
}

function describe(error: unknown) {
  if (error instanceof z.ZodError)
    return error.issues
      .map((issue) => (issue.path.length ? issue.path.join('.') + ' ' : '') + issue.message)
      .join(', ');
  return errorMessage(error);
}

/** Parses case file text. Errors name the file and line. IDs must be unique. */
export function parseJudgeCaseLines(content: string, source = 'cases'): JudgeCaseLine[] {
  const lines: JudgeCaseLine[] = [];
  const ids = new Set<string>();
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    const where = `${source} line ${index + 1}`;
    let parsed: JudgeCase;
    try {
      parsed = caseSchema.parse(JSON.parse(raw));
    } catch (error) {
      throw Error(`${where}: ${describe(error)}`, { cause: error });
    }
    if (ids.has(parsed.id)) throw Error(`${where}: duplicate case id ${parsed.id}`);
    ids.add(parsed.id);
    lines.push({ case: parsed, raw: raw.trim() });
  }
  return lines;
}

/** Parses case file text into cases. */
export function parseJudgeCases(content: string, source = 'cases'): JudgeCase[] {
  return parseJudgeCaseLines(content, source).map((line) => line.case);
}

/** Reads a case file with its lines. A missing file has none. */
export function readJudgeCaseLines(path: string): JudgeCaseLine[] {
  if (!existsSync(path)) return [];
  return parseJudgeCaseLines(readFileSync(path, 'utf8'), path);
}

/** Reads a case file. A missing file has no cases. */
export function readJudgeCases(path: string): JudgeCase[] {
  return readJudgeCaseLines(path).map((line) => line.case);
}

function serialize(lines: readonly JudgeCaseLine[]) {
  return lines.map((line) => (line.raw ?? JSON.stringify(parseJudgeCase(line.case))) + '\n').join('');
}

/**
 * Replaces the file's cases. Lines that keep their `raw` text are written unchanged. The file is
 * written to a temporary file first, so a crash never leaves half a file.
 */
export async function writeJudgeCaseLines(path: string, lines: readonly JudgeCaseLine[]) {
  const content = serialize(lines);
  parseJudgeCaseLines(content, path);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, path);
}

/** Identifies a case by what the judge sees, ignoring its ID, verdict and review state. */
export function caseContentHash(item: JudgeCase) {
  const { criterion, task, input, output, toolCalls, record } = item;
  return fingerprint({
    criterion,
    task: task ?? null,
    input: input ?? null,
    output: output ?? null,
    toolCalls: toolCalls ?? null,
    record: record ?? null,
  });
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

/**
 * Adds cases to the end of a file. A case whose content is already in the file is skipped, and
 * existing lines are never touched. Returns the cases that were added, with any new IDs.
 */
export async function appendJudgeCases(path: string, additions: readonly JudgeCase[]) {
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const existing = parseJudgeCases(before, path);
  const seen = new Set(existing.map(caseContentHash));
  const ids = new Set(existing.map((item) => item.id));
  const added: JudgeCase[] = [];
  for (const item of additions.map(parseJudgeCase)) {
    const hash = caseContentHash(item);
    if (seen.has(hash)) continue;
    const id = ids.has(item.id) ? freeId(item, ids, path) : item.id;
    seen.add(hash);
    ids.add(id);
    added.push(id === item.id ? item : { ...item, id });
  }
  if (!added.length) return added;
  await mkdir(dirname(path), { recursive: true });
  const separator = before && !before.endsWith('\n') ? '\n' : '';
  await appendFile(path, separator + serialize(added.map((item) => ({ case: item }))), 'utf8');
  return added;
}

/** The criterion a case points at: a rubric key on the judge, or the inline criterion. */
export function caseRequirement(judge: AnyJudge, item: JudgeCase): Criterion {
  if (typeof item.criterion !== 'string') return item.criterion;
  const entry = judge.rubric[item.criterion];
  if (!entry) throw Error(`Case ${item.id}: judge ${judge.name} has no rubric entry ${item.criterion}.`);
  return entry;
}

/** The record a case points at: a saved artifact beside the case file, or a synthetic one. */
export async function caseRecord(item: JudgeCase, caseFile: string): Promise<Execution> {
  if (item.record !== undefined) return loadExecution(resolve(dirname(caseFile), item.record));
  return syntheticRecord({ id: item.id, input: item.input, output: item.output, toolCalls: item.toolCalls });
}

