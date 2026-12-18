// Keeps Circuit's test files out of a project's own Vitest run, for `circuit init`.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readPackageJson } from './workspace.js';

/** The flag init adds. Double quotes, so the script also works in Windows cmd. */
export const excludeFlag = '--exclude "**/*.circuit.test.*"';

/** What init can do with one package.json script. */
export type ScriptAction =
  | { kind: 'edit'; next: string }
  | { kind: 'present' }
  | { kind: 'print'; reason: string; next?: string }
  | { kind: 'none' };

const runners = [['npx'], ['bunx'], ['yarn'], ['pnpm', 'exec'], ['pnpm'], ['bun', 'x']];

/** True when the script starts vitest anywhere in it. */
export function runsVitest(script: string) {
  return /(^|[\s;&|()])vitest(\s|$)/.test(script);
}

/**
 * Decides what to do with a script. Only a single plain vitest command is edited; anything that
 * runs other commands, sets variables first or goes through another tool is left to the user.
 * `major` is the project's Vitest major, which must be 2 or later for an edit.
 */
export function classifyScript(script: string, major: number | undefined): ScriptAction {
  if (!runsVitest(script)) return { kind: 'none' };
  if (/--exclude(=|\s+)["']?[^\s"']*circuit\.test/.test(script)) return { kind: 'present' };
  const next = script.trimEnd() + ' ' + excludeFlag;
  if (/&&|\|\||[|;<>`]|\$\(|(^|\s)&(\s|$)/.test(script))
    return { kind: 'print', reason: 'it runs more than one command' };
  const words = script.trim().split(/\s+/);
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) return { kind: 'print', reason: 'it sets environment variables first', next };
  const runner = runners.find((r) => r.every((word, i) => words[i] === word));
  if (words[runner?.length ?? 0] !== 'vitest') return { kind: 'print', reason: 'it starts vitest through another tool', next };
  if (major === undefined || major < 2)
    return { kind: 'print', reason: major === undefined ? 'the Vitest version is unknown' : 'Vitest ' + major + ' is older than 2', next };
  return { kind: 'edit', next };
}

/** The major of the Vitest installed for `dir`, else of its declared range. */
export async function vitestMajor(dir: string, declared?: string): Promise<number | undefined> {
  for (let d = dir; ; d = dirname(d)) {
    const file = join(d, 'node_modules', 'vitest', 'package.json');
    if (existsSync(file)) {
      try {
        const major = Number(String(JSON.parse(await readFile(file, 'utf8')).version).split('.')[0]);
        if (Number.isInteger(major)) return major;
      } catch {}
      break;
    }
    if (dirname(d) === d) break;
  }
  const match = declared?.match(/\d+/);
  return match ? Number(match[0]) : undefined;
}

/** The Vitest range a package.json declares, if any. */
export function declaredVitest(pkg: Record<string, unknown> | undefined): string | undefined {
  for (const field of ['devDependencies', 'dependencies'] as const) {
    const range = (pkg?.[field] as Record<string, unknown> | undefined)?.vitest;
    if (typeof range === 'string') return range;
  }
  return undefined;
}

/** One script in one package.json and what to do with it. */
export interface ScriptPlan {
  dir: string;
  script: string;
  before: string;
  action: Exclude<ScriptAction, { kind: 'none' }>;
}

/** What init found in one package: its scripts that run vitest, and whether it has Vitest at all. */
export interface PackageScan {
  dir: string;
  /** The package declares Vitest or one of its scripts runs it. */
  usesVitest: boolean;
  major?: number;
  plans: ScriptPlan[];
}

/**
 * Finds the scripts in `dir`'s package.json that run vitest, and what to do with each. `fallback`
 * is the workspace root's Vitest range, for packages that use the root's Vitest.
 */
export async function scanPackage(dir: string, fallback?: string): Promise<PackageScan> {
  const pkg = await readPackageJson(dir);
  const own = declaredVitest(pkg);
  const declared = own ?? fallback;
  const scripts = Object.entries((pkg?.scripts ?? {}) as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && runsVitest(entry[1]),
  );
  if (!own && !scripts.length) return { dir, usesVitest: false, plans: [] };
  const major = await vitestMajor(dir, declared);
  const plans = scripts.map(([script, before]) => ({
    dir,
    script,
    before,
    action: classifyScript(before, major) as ScriptPlan['action'],
  }));
  return { dir, usesVitest: true, ...(major === undefined ? {} : { major }), plans };
}

/**
 * Writes the edits into each package.json, keeping its indent, line endings and final newline.
 * JSON has no comments and `JSON.parse` keeps key order, so only the scripts change.
 */
export async function applyEdits(plans: readonly ScriptPlan[]) {
  const byDir = new Map<string, ScriptPlan[]>();
  for (const plan of plans) if (plan.action.kind === 'edit') byDir.set(plan.dir, [...(byDir.get(plan.dir) ?? []), plan]);
  for (const [dir, edits] of byDir) {
    const file = join(dir, 'package.json');
    const text = await readFile(file, 'utf8');
    const pkg = JSON.parse(text) as { scripts: Record<string, string> };
    for (const edit of edits) if (edit.action.kind === 'edit') pkg.scripts[edit.script] = edit.action.next;
    const indent = text.match(/^[ \t]+(?=")/m)?.[0] ?? 2;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const body = JSON.stringify(pkg, null, indent).replace(/\n/g, eol);
    await writeFile(file, body + (/\r?\n$/.test(text) ? eol : ''));
  }
}
