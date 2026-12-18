// `circuit init`: writes a starter config, keeps saved evidence out of git and keeps Circuit's
// test files out of the project's own Vitest run.
import { existsSync } from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { glob } from 'tinyglobby';
import { resolveConfig } from './config.js';
import { manifest } from './package.js';
import { applyEdits, declaredVitest, excludeFlag, scanPackage, type PackageScan, type ScriptPlan } from './vitest-scripts.js';
import { findWorkspace, readPackageJson } from './workspace.js';

/** The files Circuit runs. The extensions are listed so snapshots such as `x.circuit.test.ts.snap` don't match. */
export const circuitInclude = '**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}';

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
  /** Asks a yes/no question. Absent when there is no terminal to ask in, and then nothing is edited. */
  ask?: (question: string) => Promise<boolean>;
  /** Called with each line as soon as it's known, so a question comes after the lines that explain it. */
  log?: (line: string) => void;
}

/**
 * Adds the evidence folder to an existing `.gitignore`. Returns what happened, so the caller can
 * tell the user: 'added', 'present' (already ignored) or 'missing' (no .gitignore to edit).
 */
export async function ignoreEvidence(cwd = process.cwd()): Promise<'added' | 'present' | 'missing'> {
  const file = resolve(cwd, '.gitignore');
  if (!existsSync(file)) return 'missing';
  const folder = resolveConfig().directory.replace(/^\.\//, '').replace(/\/$/, '');
  const text = await readFile(file, 'utf8');
  // `.circuit`, `/.circuit/`, `.circuit/*` and `.circuit/**` all ignore the folder.
  const entry = (line: string) => line.trim().replace(/^\//, '').replace(/\/(\*\*?)?$/, '');
  if (text.split(/\r?\n/).some((line) => entry(line) === folder)) return 'present';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  await appendFile(file, (text === '' || text.endsWith('\n') ? '' : eol) + folder + '/' + eol);
  return 'added';
}

/** Runs `circuit init` in `cwd` and returns the lines it printed. */
export async function init(cwd = process.cwd(), options: InitOptions = {}): Promise<string[]> {
  const lines: string[] = [];
  const say = (line: string) => {
    lines.push(line);
    options.log?.(line);
  };
  const root = resolve(cwd);
  try {
    await writeFile(join(root, 'circuit.config.ts'), starterConfig, { flag: 'wx' });
    say('Created circuit.config.ts');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    say('circuit.config.ts already exists, so it was left as it is.');
  }
  const folder = resolveConfig().directory;
  const ignored = await ignoreEvidence(root);
  if (ignored === 'added') say('Added ' + folder + '/ to .gitignore');
  if (ignored === 'missing') say('Tip: add ' + folder + '/ to .gitignore. Circuit saves evidence there.');
  const dirs = await packageDirs(root, say);
  const rootVitest = declaredVitest(await readPackageJson(root));
  const scans = (await Promise.all(dirs.map((dir) => scanPackage(dir, rootVitest)))).filter((scan) => scan.usesVitest);
  if (scans.length) await fixScripts(root, scans, dirs.length > 1, options, say);
  if (dirs.length > 1) await workspaceNotes(root, dirs.slice(1), say);
  return lines;
}

/** The package folders init checks: every package from a workspace root, else only `root`. */
async function packageDirs(root: string, say: (line: string) => void): Promise<string[]> {
  const workspace = await findWorkspace(root);
  if (!workspace) return [root];
  if (workspace.root !== root) {
    say(
      'This package is in the workspace at ' + display(workspace.root, root) +
        '. Circuit is set up for this package only. Run circuit init at the workspace root to cover every package.',
    );
    return [root];
  }
  if (!workspace.packages) {
    say("Couldn't read this workspace's package list. Add " + excludeFlag + " to each package's vitest script by hand.");
    return [root];
  }
  const packages = workspace.packages.filter((dir) => dir !== root);
  say(
    'Workspace with ' + plural(packages.length, 'package') +
      ': Circuit runs from here and finds *.circuit.test.* files in every package.',
  );
  return [root, ...packages];
}

/** Explains why the exclude is needed, then adds it to the scripts it's safe to edit. */
async function fixScripts(
  root: string,
  scans: PackageScan[],
  workspace: boolean,
  options: InitOptions,
  say: (line: string) => void,
) {
  say("Plain vitest would also load Circuit's *.circuit.test.* files, outside Circuit's settings.");
  const ours = Number(manifest.dependencies?.vitest?.match(/\d+/)?.[0]);
  for (const scan of scans)
    if (scan.major !== undefined && scan.major !== ours)
      say(
        packageFile(root, scan.dir) + ': Vitest ' + scan.major + ' would fail to load them, since Circuit runs Vitest ' +
          ours + '.',
      );
  const plans = scans.flatMap((scan) => scan.plans);
  // A workspace root often declares Vitest only for its packages to use.
  for (const scan of scans)
    if (!scan.plans.length && !(workspace && scan.dir === root))
      say(packageFile(root, scan.dir) + ' has Vitest but no script runs it. Run vitest with ' + excludeFlag + '.');
  for (const plan of plans) {
    const where = packageFile(root, plan.dir) + ' scripts.' + plan.script;
    if (plan.action.kind === 'present') say(where + ' already excludes them.');
    if (plan.action.kind === 'print')
      say(
        where + ' was left as it is, because ' + plan.action.reason + '. ' +
          (plan.action.next ? 'Change it to: ' + plan.action.next : 'Add ' + excludeFlag + ' to its vitest command.'),
      );
  }
  const edits = plans.filter((plan): plan is ScriptPlan & { action: { kind: 'edit'; next: string } } => plan.action.kind === 'edit');
  if (!edits.length) return;
  for (const edit of edits) {
    say('  ' + packageFile(root, edit.dir) + ' scripts.' + edit.script);
    say('    before: ' + edit.before);
    say('    after:  ' + edit.action.next);
  }
  const count = plural(edits.length, 'script');
  const accepted = options.yes || (options.ask ? await options.ask('Add --exclude to ' + count + '? [Y/n] ') : undefined);
  if (accepted === undefined)
    say('Not changed, since there was no terminal to ask in. Run circuit init --yes to apply, or edit them by hand.');
  else if (accepted) {
    await applyEdits(edits);
    say('Updated ' + count + '.');
  } else say('Left package.json unchanged.');
}

/** What a workspace root needs beyond the scripts: package-level Vitest configs and its own install. */
async function workspaceNotes(root: string, packages: string[], say: (line: string) => void) {
  for (const dir of packages) {
    const [config] = await glob('vitest.config.{ts,mts,cts,js,mjs,cjs}', { cwd: dir });
    if (config)
      say(
        display(join(dir, config), root) + " won't apply to Circuit tests, since Circuit runs from the workspace root. " +
          'Use a root Vitest projects config, or run circuit init inside that package.',
      );
  }
  if (!existsSync(join(root, 'node_modules', manifest.name)))
    say("Add circuit-cli to the root package.json's devDependencies, so circuit can run from here.");
}

function packageFile(root: string, dir: string) {
  return display(join(dir, 'package.json'), root);
}

/** A path relative to `from`, with forward slashes. */
function display(path: string, from: string) {
  return (relative(from, path) || '.').split(sep).join('/');
}

function plural(n: number, word: string) {
  return n + ' ' + word + (n === 1 ? '' : 's');
}
