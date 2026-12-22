// Turns `circuit init`'s plan and results into the lines it prints. Pure: no reads, no writes.
import { basename, relative, sep } from 'node:path';
import { circuitInclude } from '../../test-files.js';
import type { InitPlan, ScriptEditPlan } from './plan.js';
import { manifest } from '../../package.js';
import { majorOf, type EditResult } from './package-json.js';
import { excludeFlag } from './vitest-scripts.js';
import { plural } from '../../report-terminal.js';

/** A path relative to `from`, with forward slashes. */
export function display(path: string, from: string) {
  return (relative(from, path) || '.').split(sep).join('/');
}

const packageFile = (plan: InitPlan, dir: string) => display(dir + sep + 'package.json', plan.root);

/** What happened to the config file. */
export function configLines(plan: InitPlan): string[] {
  if (!plan.existingConfig) return ['Created circuit.config.ts'];
  const name = basename(plan.existingConfig.file);
  const lines = [name + ' already exists, so it was left as it is.'];
  if (!plan.existingConfig.include)
    lines.push("It sets no include, so circuit test runs every test file. Add include: ['" + circuitInclude + "'].");
  return lines;
}

/** What happened to .gitignore. */
export function ignoreLines(status: 'added' | 'present' | 'missing', folder: string): string[] {
  if (status === 'added') return ['Added ' + folder + '/ to .gitignore'];
  if (status === 'missing') return ['Tip: add ' + folder + '/ to .gitignore. Circuit saves evidence there.'];
  return [];
}

/** Which packages init covers. */
export function scopeLines(plan: InitPlan): string[] {
  const scope = plan.scope;
  if (scope.kind === 'member')
    return [
      'This package is in the workspace at ' + display(scope.root, plan.root) +
        '. Circuit is set up for this package only. Run circuit init at the workspace root to cover every package.',
    ];
  if (scope.kind === 'unreadable')
    return ["Couldn't read this workspace's package list. Add " + excludeFlag + " to each package's vitest script by hand."];
  if (scope.kind === 'workspace')
    return [
      'Workspace with ' + plural(scope.packages, 'package') +
        ': Circuit runs from here and finds *.circuit.test.* files in every package.',
    ];
  return [];
}

/** Why the exclude is needed, what init leaves alone, and each edit it would make. */
export function scriptLines(plan: InitPlan): string[] {
  if (!plan.scans.length) return [];
  const lines = ["Plain vitest would also load Circuit's *.circuit.test.* files, outside Circuit's settings."];
  const ours = majorOf(manifest.dependencies?.vitest);
  for (const scan of plan.scans)
    if (scan.major !== undefined && scan.major !== ours)
      lines.push(packageFile(plan, scan.dir) + ': Vitest ' + scan.major + ' would fail to load them, since Circuit runs Vitest ' + ours + '.');
  // A workspace root often declares Vitest only for its packages to use.
  for (const scan of plan.scans)
    if (!scan.plans.length && !(plan.scope.kind === 'workspace' && scan.dir === plan.root))
      lines.push(packageFile(plan, scan.dir) + ' has Vitest but no script runs it. Run vitest with ' + excludeFlag + '.');
  for (const script of plan.scans.flatMap((scan) => scan.plans)) {
    const where = packageFile(plan, script.dir) + ' scripts.' + script.script;
    if (script.action.kind === 'present') lines.push(where + ' already excludes them.');
    if (script.action.kind === 'print')
      lines.push(
        where + ' was left as it is, because ' + script.action.reason + '. ' +
          (script.action.next ? 'Change it to: ' + script.action.next : 'Add ' + excludeFlag + ' to its vitest command.'),
      );
    if (script.action.kind === 'edit')
      lines.push('  ' + where, '    before: ' + script.before, '    after:  ' + script.action.next);
  }
  return lines;
}

/** The question init asks before it edits. */
export function question(edits: readonly ScriptEditPlan[]) {
  return 'Add --exclude to ' + plural(edits.length, 'script') + '? [Y/n] ';
}

/**
 * What came of the edits: `undefined` when there was nobody to ask, `false` when the answer was
 * no, else what was applied and skipped.
 */
export function resultLines(plan: InitPlan, result: EditResult<ScriptEditPlan> | false | undefined): string[] {
  if (result === undefined)
    return ['Not changed, since there was no interactive terminal to ask in. Run circuit init --yes to apply, or edit them by hand.'];
  if (result === false) return ['Left package.json unchanged.'];
  const lines = result.applied.length ? ['Updated ' + plural(result.applied.length, 'script') + '.'] : [];
  for (const { edit, reason, recovery } of result.skipped) {
    const advice = recovery === 'retry' ? 'Run circuit init again.'
      : recovery === 'manual' ? 'Review scripts.' + edit.script + ' and change it manually to: ' + edit.after
      : 'Check the file and its permissions or add ' + excludeFlag + ' to the Vitest command manually.';
    lines.push(packageFile(plan, edit.dir) + ' scripts.' + edit.script + ' was not changed, because ' + reason + '. ' + advice);
  }
  return lines;
}

/** What a workspace root needs beyond the scripts. */
export function workspaceLines(plan: InitPlan): string[] {
  const lines = plan.packageConfigs.map(
    (file) =>
      display(file, plan.root) + " won't apply to Circuit tests run from the workspace root. " +
      "List the packages in the root Vitest config's test.projects, or run circuit init inside that package.",
  );
  if (plan.missingRootInstall) lines.push("Add circuit-cli to the root package.json's devDependencies, so circuit can run from here.");
  return lines;
}
