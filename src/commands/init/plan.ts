// Works out what `circuit init` would do in a folder, without changing anything.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { findConfigFile } from '../../config-file.js';
import { manifest } from '../../package.js';
import { readPackageJson } from './package-json.js';
import { declaredVitest, scanPackage, type MajorCache, type PackageScan, type ScriptPlan } from './vitest-scripts.js';
import { findWorkspace } from './workspace.js';

/** Which packages init covers. */
export type InitScope =
  | { kind: 'project' }
  | { kind: 'workspace'; packages: number }
  | { kind: 'member'; root: string }
  | { kind: 'unreadable' };

export interface InitPlan {
  root: string;
  /** The config already there, and whether it sets `include`. Undefined when init creates one. */
  existingConfig?: { file: string; include: boolean };
  scope: InitScope;
  /** The packages that use Vitest, with what to do with each script that runs it. */
  scans: PackageScan[];
  /** `vitest.config.*` files inside workspace packages, which a run from the root won't use without a root `projects` config. */
  packageConfigs: string[];
  /** At a workspace root: circuit-cli isn't installed there, so `circuit` can't run from it. */
  missingRootInstall: boolean;
}

/** An edit init can make: a script plan of the edit kind, with the value it writes. */
export type ScriptEditPlan = ScriptPlan & { action: { kind: 'edit'; next: string }; after: string };

/** The scripts init would change. */
export function editsIn(plan: InitPlan): ScriptEditPlan[] {
  return plan.scans
    .flatMap((scan) => scan.plans)
    .flatMap((p) => (p.action.kind === 'edit' ? [{ ...p, action: p.action, after: p.action.next }] : []));
}

const vitestConfigNames = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => 'vitest.config.' + ext);

/** Reads the folder and its workspace, and decides what init would do. Writes nothing. */
export async function planInit(cwd: string): Promise<InitPlan> {
  const root = resolve(cwd);
  const existing = findConfigFile(root);
  const existingConfig = existing
    ? { file: existing, include: setsInclude(await readFile(existing, 'utf8').catch(() => '')) }
    : undefined;
  const { scope, dirs } = await scopeOf(root);
  const rootVitest = declaredVitest(await readPackageJson(root));
  const cache: MajorCache = new Map();
  const scans: PackageScan[] = [];
  // One package at a time: a large monorepo shouldn't open hundreds of files at once.
  for (const dir of dirs) {
    const scan = await scanPackage(dir, rootVitest, cache);
    if (scan) scans.push(scan);
  }
  const workspace = scope.kind === 'workspace';
  // A root `projects` config runs each package's Circuit tests under its own config.
  const projects = workspace ? await rootProjects(root) : undefined;
  const packageConfigs = workspace
    ? dirs
        .slice(1)
        .filter((dir) => !projects || !listsPackage(projects, relative(root, dir)))
        .flatMap((dir) => vitestConfigNames.map((name) => join(dir, name)).filter((file) => existsSync(file)))
    : [];
  return {
    root,
    ...(existingConfig ? { existingConfig } : {}),
    scope,
    scans,
    packageConfigs,
    missingRootInstall: workspace && !existsSync(join(root, 'node_modules', manifest.name)),
  };
}

/** Removes `//` and block comments, so commented-out settings don't match a text check. A block comment starts only at a line start or after whitespace, so a glob's `/*` survives. */
function stripComments(text: string) {
  return text.replace(/(^|\s)\/\*[\s\S]*?\*\//g, '$1').replace(/^\s*\/\/.*$/gm, '');
}

/** The root Vitest config's text when it has a `projects` list, else undefined. A text check: init never runs the config. */
async function rootProjects(root: string) {
  const file = vitestConfigNames.map((name) => join(root, name)).find((path) => existsSync(path));
  const text = file ? stripComments(await readFile(file, 'utf8').catch(() => '')) : '';
  return /\bprojects\s*:/.test(text) ? text : undefined;
}

/** Whether the config text names a package folder, or a glob over its parent such as `packages/*`. */
function listsPackage(text: string, folder: string) {
  const path = folder.split(sep).join('/');
  // A closing quote or `/` must follow, so `packages/api` doesn't match `packages/api-extra`.
  const named = (prefix: string) => new RegExp(escapeRegExp(prefix) + `(?:['"\`/])`).test(text);
  return named(path) || named(dirname(path) + '/*');
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Which package folders init checks: every package at a workspace root, else only `root`. */
async function scopeOf(root: string): Promise<{ scope: InitScope; dirs: string[] }> {
  const workspace = await findWorkspace(root);
  if (!workspace) return { scope: { kind: 'project' }, dirs: [root] };
  if (workspace.root !== root) return { scope: { kind: 'member', root: workspace.root }, dirs: [root] };
  if (!workspace.packages) return { scope: { kind: 'unreadable' }, dirs: [root] };
  const packages = workspace.packages.filter((dir) => dir !== root);
  // A pnpm-workspace.yaml that only holds settings declares no other packages.
  if (!packages.length) return { scope: { kind: 'project' }, dirs: [root] };
  return { scope: { kind: 'workspace', packages: packages.length }, dirs: [root, ...packages] };
}

/**
 * Whether a config file's text sets `include`. A text check, so init never runs project code;
 * a commented-out `// include:` line doesn't count.
 */
export function setsInclude(config: string) {
  return /\binclude\s*:/.test(stripComments(config));
}
