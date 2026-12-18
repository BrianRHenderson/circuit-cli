// Finds the npm, Yarn, Bun or pnpm workspace a folder belongs to, for `circuit init`.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { glob } from 'tinyglobby';

export interface Workspace {
  /** The folder that declares the workspace. */
  root: string;
  /** Absolute package folders, sorted. Undefined when the declaration couldn't be read. */
  packages?: string[];
}

/** Reads a package.json, or undefined when there is none or it isn't valid JSON. */
export async function readPackageJson(dir: string): Promise<Record<string, unknown> | undefined> {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return undefined;
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `packages:` list of a pnpm-workspace.yaml. Reads only a plain block list of strings, which is
 * what pnpm documents; anything else returns undefined so the caller can say it couldn't tell.
 */
export function parsePnpmPackages(yaml: string): string[] | undefined {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages:\s*(#.*)?$/.test(line));
  if (start < 0) return undefined;
  const packages: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) break; // the next top-level key
    const item = line.match(/^\s+-\s+(?:"([^"]*)"|'([^']*)'|([^\s#'"][^#]*?))\s*(#.*)?$/);
    if (!item) return undefined;
    packages.push((item[1] ?? item[2] ?? item[3])!);
  }
  return packages;
}

/** The workspace globs `dir` declares, `null` when it declares none, undefined when unreadable. */
async function declaredGlobs(dir: string): Promise<string[] | null | undefined> {
  const yaml = join(dir, 'pnpm-workspace.yaml');
  if (existsSync(yaml)) return parsePnpmPackages(await readFile(yaml, 'utf8'));
  const pkg = await readPackageJson(dir);
  const workspaces = pkg?.workspaces;
  if (workspaces === undefined) return null;
  const list = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown })?.packages;
  return Array.isArray(list) && list.every((g) => typeof g === 'string') ? list : undefined;
}

/** Expands workspace globs to the package folders that hold a package.json. */
async function expand(root: string, globs: string[]): Promise<string[]> {
  const patterns = globs.map((g) => (g.startsWith('!') ? '!' : '') + g.replace(/^!/, '').replace(/\/$/, '') + '/package.json');
  const files = await glob(patterns, { cwd: root, ignore: ['**/node_modules/**'], absolute: true });
  return [...new Set(files.map((f) => resolve(dirname(f))))].sort();
}

/** The nearest workspace that `cwd` is the root of or a package in, or undefined. */
export async function findWorkspace(cwd: string): Promise<Workspace | undefined> {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const globs = await declaredGlobs(dir);
    if (globs !== null) {
      if (globs === undefined) return { root: dir };
      const packages = await expand(dir, globs);
      // A folder above cwd that doesn't list cwd's package isn't cwd's workspace.
      const here = resolve(cwd);
      if (dir === here || packages.some((p) => here === p || here.startsWith(p + sep))) return { root: dir, packages };
    }
    if (dirname(dir) === dir) return undefined;
  }
}
