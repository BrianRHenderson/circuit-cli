// Decides how to keep Circuit's test files out of a project's own Vitest scripts, for `circuit init`.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { majorOf, readPackageJson } from './package-json.js';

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
 * runs other commands, sets variables first, goes through another tool or passes arguments after
 * `--` is left to the user. `major` is the project's Vitest major, which must be 2 or later.
 */
export function classifyScript(script: string, major: number | undefined): ScriptAction {
  if (!runsVitest(script)) return { kind: 'none' };
  if (/--exclude(=|\s+)["']?[^\s"']*circuit\.test/.test(script)) return { kind: 'present' };
  const next = script.trimEnd() + ' ' + excludeFlag;
  if (/&&|\|\||[|;<>`]|\$\(|(^|\s)&(\s|$)/.test(script))
    return { kind: 'print', reason: 'it runs more than one command' };
  const words = script.trim().split(/\s+/);
  // After `--`, the flag would reach vitest as a file filter and do nothing. When vitest comes
  // before the `--`, the printed line puts the flag ahead of it.
  const dash = words.indexOf('--');
  if (dash >= 0) {
    const at = words.indexOf('vitest');
    const before = at >= 0 && at < dash ? [...words.slice(0, dash), excludeFlag, ...words.slice(dash)].join(' ') : undefined;
    return { kind: 'print', reason: 'it passes arguments after --', ...(before ? { next: before } : {}) };
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) return { kind: 'print', reason: 'it sets environment variables first', next };
  const runner = runners.find((r) => r.every((word, i) => words[i] === word));
  if (words[runner?.length ?? 0] !== 'vitest') return { kind: 'print', reason: 'it starts vitest through another tool', next };
  if (major === undefined || major < 2)
    return { kind: 'print', reason: major === undefined ? 'the Vitest version is unknown' : 'Vitest ' + major + ' is older than 2', next };
  return { kind: 'edit', next };
}

/** Installed Vitest majors already read, by the path of their package.json. */
export type MajorCache = Map<string, number | undefined>;

/** The major of the Vitest installed for `dir`, else of `declared`. */
export async function vitestMajor(dir: string, declared?: string, cache: MajorCache = new Map()): Promise<number | undefined> {
  for (let d = dir; ; d = dirname(d)) {
    const file = join(d, 'node_modules', 'vitest', 'package.json');
    if (cache.has(file)) return cache.get(file) ?? majorOf(declared);
    if (existsSync(file)) {
      let major: number | undefined;
      try {
        major = majorOf(String(JSON.parse(await readFile(file, 'utf8')).version));
      } catch {}
      cache.set(file, major);
      return major ?? majorOf(declared);
    }
    if (dirname(d) === d) return majorOf(declared);
  }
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

/** What init found in one package: its scripts that run vitest, and the Vitest major it uses. */
export interface PackageScan {
  dir: string;
  major?: number;
  plans: ScriptPlan[];
}

/**
 * Finds the scripts in `dir`'s package.json that run vitest and decides what to do with each.
 * `fallback` is the workspace root's Vitest range, for packages that use the root's Vitest.
 * Returns undefined when the package neither declares Vitest nor runs it.
 */
export async function scanPackage(dir: string, fallback?: string, cache?: MajorCache): Promise<PackageScan | undefined> {
  const pkg = await readPackageJson(dir);
  const own = declaredVitest(pkg);
  const scripts = Object.entries((pkg?.scripts ?? {}) as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && runsVitest(entry[1]),
  );
  if (!own && !scripts.length) return undefined;
  const major = await vitestMajor(dir, own ?? fallback, cache);
  const plans = scripts.map(([script, before]) => ({
    dir,
    script,
    before,
    action: classifyScript(before, major) as ScriptPlan['action'],
  }));
  return { dir, ...(major === undefined ? {} : { major }), plans };
}
