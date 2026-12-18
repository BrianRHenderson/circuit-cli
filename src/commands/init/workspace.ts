// Finds the npm, Yarn, Bun or pnpm workspace a folder belongs to, for `circuit init`.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { glob } from 'tinyglobby';
import { readPackageJson } from './package-json.js';

export interface Workspace {
  /** The folder that declares the workspace. */
  root: string;
  /** Absolute package folders, sorted. Undefined when the declaration couldn't be read. */
  packages?: string[];
}

const unquote = (item: string) => item.trim().replace(/^(['"])(.*)\1$/, '$2');

/**
 * The `packages:` list of a pnpm-workspace.yaml, as a block list or a one-line flow list. A file
 * with no `packages:` key, such as one that only holds pnpm settings, is a one-package workspace,
 * so the list is empty. Anything else returns undefined, so the caller can say it couldn't tell.
 */
export function parsePnpmPackages(yaml: string): string[] | undefined {
  const lines = yaml.replace(/^\uFEFF/, '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start < 0) return [];
  const rest = lines[start]!.replace(/^packages\s*:/, '').replace(/\s+#.*$/, '').trim();
  if (rest) {
    const flow = rest.match(/^\[(.*)\]$/);
    if (!flow) return undefined;
    const items = flow[1]!.split(',').map(unquote).filter(Boolean);
    return items.every((item) => !/^[&*]|[[\]{}]/.test(item)) ? items : undefined;
  }
  const packages: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    // The next top-level key. YAML lets a list sit at its key's own indent, so `- x` continues the list.
    if (!/^\s|^-\s/.test(line)) break;
    const item = line.match(/^\s*-\s+(?:"([^"]*)"|'([^']*)'|([^\s#'"&*][^#]*?))\s*(#.*)?$/);
    if (!item) return undefined;
    packages.push((item[1] ?? item[2] ?? item[3])!);
  }
  return packages;
}

/** The workspace globs `dir` declares, `null` when it declares none, undefined when unreadable. */
async function declaredGlobs(dir: string): Promise<string[] | null | undefined> {
  const yaml = join(dir, 'pnpm-workspace.yaml');
  if (existsSync(yaml)) {
    try {
      return parsePnpmPackages(await readFile(yaml, 'utf8'));
    } catch {
      return undefined;
    }
  }
  const workspaces = (await readPackageJson(dir))?.workspaces;
  if (workspaces === undefined) return null;
  const list = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown })?.packages;
  return Array.isArray(list) && list.every((g) => typeof g === 'string') ? list : undefined;
}

/** Expands workspace globs to the package folders that hold a package.json. */
async function expand(root: string, globs: string[]): Promise<string[]> {
  const patterns = globs.map((g) => (g.startsWith('!') ? '!' : '') + g.replace(/^!/, '').replace(/\/$/, '') + '/package.json');
  if (!patterns.some((p) => !p.startsWith('!'))) return [];
  const files = await glob(patterns, {
    cwd: root,
    ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**'],
    absolute: true,
  });
  return [...new Set(files.map((f) => resolve(dirname(f))))].sort();
}

/** The nearest workspace that `cwd` is the root of or a package in, or undefined. */
export async function findWorkspace(cwd: string): Promise<Workspace | undefined> {
  const here = resolve(cwd);
  for (let dir = here; ; dir = dirname(dir)) {
    const globs = await declaredGlobs(dir);
    if (globs === undefined) {
      // A declaration init can't read only counts where init runs: whether one further up lists
      // this folder can't be told, and claiming a standalone project for it would be wrong.
      if (dir === here) return { root: dir };
    } else if (globs !== null) {
      const packages = await expand(dir, globs);
      // A folder above cwd that doesn't list cwd's package isn't cwd's workspace.
      if (dir === here || packages.some((p) => here === p || here.startsWith(p + sep))) return { root: dir, packages };
    }
    if (dirname(dir) === dir) return undefined;
  }
}
