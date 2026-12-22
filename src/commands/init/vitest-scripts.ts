// Decides how to keep Circuit's test files out of a project's own Vitest scripts, for `circuit init`.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { circuitExclude } from '../../test-files.js';
import { majorOf, readPackageJson } from './package-json.js';

/** The flag init adds. Double quotes, so the script also works in Windows cmd. */
export const excludeFlag = `--exclude "${circuitExclude}"`;

/** What init can do with one package.json script. */
export type ScriptAction =
  | { kind: 'edit'; next: string }
  | { kind: 'present' }
  | { kind: 'print'; reason: string; next?: string };

const runners = [['npx'], ['bunx'], ['yarn'], ['pnpm', 'exec'], ['pnpm'], ['bun', 'x']];

/** True when the script starts vitest anywhere in it. */
export function runsVitest(script: string) {
  return /(^|[\s;&|()])vitest(\s|$)/.test(script);
}

/**
 * Decides what to do with a script. Only a single plain vitest command is edited; anything that
 * runs other commands, sets variables first, goes through another tool or passes arguments after
 * `--` is left to the user. `script` must run vitest (see runsVitest). `major` is the project's Vitest major, which must be 2 or later.
 */
export function classifyScript(script: string, major: number | undefined): ScriptAction {
  // Recognize exclusions per command, but never rewrite a compound script.
  if (/[&|;<>`\r\n]|\$\(/.test(script)) {
    if (!/[<>`#\\^$%()]/.test(script)) {
      const commands = script.split(/[&|;\r\n]+/).filter(runsVitest);
      if (commands.length && commands.every((cmd) => classifyScript(cmd, major).kind === 'present'))
        return { kind: 'present' };
    }
    return { kind: 'print', reason: 'it runs more than one command' };
  }
  // Accept simple quoted arguments only. Keep offsets so suggestions preserve whitespace.
  if (/[#\\^$%()]/.test(script) || /["']/.test(script.replace(/"[^"]*"|'[^']*'/g, '')))
    return { kind: 'print', reason: 'it contains ambiguous shell syntax' };
  const tokens = [...script.matchAll(/(?:[^\s"']|"[^"]*"|'[^']*')+/g)];
  const words = tokens.map((m) => m[0]);
  const unquote = (word: string) => word.replace(/^(["'])(.*)\1$/, '$2');
  const dash = words.findIndex((word) => unquote(word) === '--');
  const at = words.indexOf('vitest');
  for (let i = at + 1; at >= 0 && i < (dash < 0 ? words.length : dash); i++) {
    const word = words[i]!;
    const glob = word === '--exclude' ? words[i + 1] : word.match(/^--exclude=(.+)$/)?.[1];
    if (glob && unquote(glob) === circuitExclude) return { kind: 'present' };
  }
  if (dash >= 0) {
    const offset = tokens[dash]!.index;
    const next = at >= 0 && at < dash ? script.slice(0, offset) + excludeFlag + ' ' + script.slice(offset) : undefined;
    return { kind: 'print', reason: 'it passes arguments after --', ...(next ? { next } : {}) };
  }
  const next = script.trimEnd() + ' ' + excludeFlag;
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
  action: ScriptAction;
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
    action: classifyScript(before, major),
  }));
  return { dir, ...(major === undefined ? {} : { major }), plans };
}
