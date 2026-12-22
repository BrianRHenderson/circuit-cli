// `circuit init`: writes a starter config, keeps saved evidence out of git and keeps Circuit's
// test files out of the project's own Vitest run. The plan comes from plan.ts and the
// printed lines from render.ts; this file makes the writes and asks the question.
import { existsSync } from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { resolveConfig } from '../../config.js';
import { circuitInclude } from '../../test-files.js';
import { editsIn, planInit, type ScriptEditPlan } from './plan.js';
import { configLines, ignoreLines, question, resultLines, scopeLines, scriptLines, workspaceLines } from './render.js';
import { manifest } from '../../package.js';
import { editScripts, type EditResult } from './package-json.js';

export const starterConfig =
  "import { defineConfig } from '" +
  manifest.name +
  "/config';\n\nexport default defineConfig({\n" +
  "  include: ['" +
  circuitInclude +
  "'],\n" +
  "  artifacts: 'on-failure',\n" +
  '  // fileConcurrency: 1, // one local model: run test files one at a time\n' +
  '});\n';

export interface InitOptions {
  /** Apply script edits without asking. */
  yes?: boolean;
  /** Asks a yes/no question. Absent when there is no interactive terminal, and then nothing is edited. */
  ask?: (question: string) => Promise<boolean>;
  /** Where each line goes, as soon as it's known. Default `console.log`. */
  log?: (line: string) => void;
}

/**
 * Adds the evidence folder to an existing `.gitignore`. Returns what happened, so the caller can
 * tell the user: 'added', 'present' (already ignored) or 'missing' (no .gitignore to edit).
 */
export async function ignoreEvidence(cwd = process.cwd()): Promise<'added' | 'present' | 'missing'> {
  const file = resolve(cwd, '.gitignore');
  if (!existsSync(file)) return 'missing';
  const folder = evidenceFolder();
  const text = await readFile(file, 'utf8');
  // `.circuit`, `/.circuit/`, `.circuit/*` and `.circuit/**` all ignore the folder.
  const entry = (line: string) => line.trim().replace(/^\//, '').replace(/\/(\*\*?)?$/, '');
  if (text.split(/\r?\n/).some((line) => entry(line) === folder)) return 'present';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  await appendFile(file, (text === '' || text.endsWith('\n') ? '' : eol) + folder + '/' + eol);
  return 'added';
}

const evidenceFolder = () => resolveConfig().directory.replace(/^\.\//, '').replace(/\/$/, '');

/** Applies script edits one package.json at a time; a failure in one package skips only its edits. */
export async function applyScriptEdits(edits: readonly ScriptEditPlan[]): Promise<EditResult<ScriptEditPlan>> {
  const result: EditResult<ScriptEditPlan> = { applied: [], skipped: [] };
  for (const dir of new Set(edits.map((edit) => edit.dir))) {
    const done = await editScripts(dir, edits.filter((edit) => edit.dir === dir));
    result.applied.push(...done.applied);
    result.skipped.push(...done.skipped);
  }
  return result;
}

/**
 * Whether init may ask its question: only on a real terminal, and not in CI, where a
 * pseudo-terminal (`docker run -t`, some runners) would wait for an answer nobody gives.
 * `CI=false` or `CI=0` counts as not CI.
 */
export function canAsk(terminal: { stdin?: boolean; stdout?: boolean }, ci: string | undefined) {
  const inCI = ci !== undefined && ci !== '' && !/^(false|0)$/i.test(ci);
  return Boolean(terminal.stdin && terminal.stdout) && !inCI;
}

/** Asks a yes/no question on the terminal. Enter means yes; closing the input (Ctrl-D) means no. */
export async function askOnTerminal(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const closed = new Promise<boolean>((done) => rl.once('close', () => done(false)));
    const answered = rl.question(question).then((answer) => /^(y|yes)?$/i.test(answer.trim()));
    return await Promise.race([answered, closed]);
  } finally {
    rl.close();
  }
}

/** Runs `circuit init` in `cwd`. */
export async function init(cwd = process.cwd(), options: InitOptions = {}): Promise<void> {
  const log = options.log ?? ((line: string) => console.log(line));
  const print = (lines: string[]) => lines.forEach((line) => log(line));
  const plan = await planInit(cwd);
  if (!plan.existingConfig) await writeFile(join(plan.root, 'circuit.config.ts'), starterConfig, { flag: 'wx' });
  print(configLines(plan));
  print(ignoreLines(await ignoreEvidence(plan.root), resolveConfig().directory));
  print(scopeLines(plan));
  print(scriptLines(plan));
  const edits = editsIn(plan);
  if (edits.length) {
    const accepted = options.yes || (options.ask ? await options.ask(question(edits)) : undefined);
    print(resultLines(plan, accepted ? await applyScriptEdits(edits) : accepted));
  }
  print(workspaceLines(plan));
}
