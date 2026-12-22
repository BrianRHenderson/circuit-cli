#!/usr/bin/env node
import { redactRecord } from './redaction.js';
import type { WorkerSettings } from './worker-settings.js';
import { startBudgetCoordinator } from './run-budget-ipc.js';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { z } from 'zod';
import { defineConfig, resolveConfig, type CircuitConfig, type Config } from './config.js';
import { passedToVitest } from './cli-flags.js';
import { readableError } from './readable-error.js';
import { loadProjectConfig } from './config-file.js';
import { loadExecutions, safeEvidence } from './artifacts.js';
import { redact, type Redaction } from './redaction.js';
import { fingerprint } from './records.js';
import {
  collectReport,
  exitCode,
  junit,
  terminal,
} from './report.js';
import { openBaselines } from './baseline-files.js';
import { replayCommand } from './commands/replay.js';
import { parseRerun, rerunSelectionMetadata, selectRerun } from './rerun.js';
import { createVitestRunner, printVitestHelp } from './runner/vitest.js';
import type { RunListener } from './runner/types.js';
import { compareTraces } from './trace-diff.js';
import { needsBudgetCoordinator } from './run-budget.js';
import { limitsFileParallelism, liveOverlapNote } from './live-overlap.js';

const args = process.argv.slice(2),
  command = args.shift() ?? 'test';
let redaction: Redaction = {};
function take(name: string) {
  const i = args.findIndex((a) => a === name || a.startsWith(name + '='));
  if (i < 0) return;
  const flag = args.splice(i, 1)[0]!;
  const value = flag === name ? args.splice(i, 1)[0] : flag.slice(name.length + 1);
  if (!value || value.startsWith('--')) throw Error('Missing value for ' + name);
  return value;
}
function flag(name: string) {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}
const usage = `Usage: circuit <command> [options]

Commands:
  init                       Create circuit.config.ts
  test [files] [options]     Run Circuit tests (the default command)
  list [files]               List tests without running them
  inspect <file>             Print a saved execution, with redaction applied
  replay <file|dir> --check <module.mjs> [--reporter json]
                             Re-check saved executions without calling the agent
  compare <left> <right> [--reporter terminal|json]  Compare saved JSON test reports offline
  diff <left> <right>        Compare two saved executions
  generate --judge <name>    Write unreviewed judge cases with a generator model
  review --judge <name>      Accept, flip, skip or delete unreviewed judge cases

Run circuit help <command> for a command's options.`;
const initUsage = `Usage: circuit init [--yes]

Creates circuit.config.ts, adds the evidence folder to .gitignore, and keeps *.circuit.test.*
files out of the project's own Vitest run. Run at a workspace root, it checks every package.

When a package.json script runs plain vitest, init shows the change and asks before adding
--exclude "**/*.circuit.test.*" to it. Without an interactive terminal, or when CI is set,
it only prints the change.

Options:
  --yes   Add the exclude without asking`;
const generateUsage = `Usage: circuit generate --judge <name> [options]

Writes good and bad variants of real outputs as unreviewed cases in the judge's case file.
Never runs during circuit test.

Options:
  --judge <name>                 The judge to generate cases for (required)
  --from <path>                  Seed recordings (file or directory) or a case file
                                 (default: the reviewed cases in the judge's case file)
  --variants <n>                 Variants per seed and criterion (default 3)
  --criterion <key>              Only this rubric entry (repeatable)
  --out <path>                   Case file (default judges/<name>/cases.jsonl)
  --generator <provider>:<model> Overrides generator in circuit.config.ts for this run
  --max-calls <n>                Refuse to start above this many generator calls
  --env-file <path>              Load environment variables (API keys) first
  --circuit-config <path>        Config file (default circuit.config.ts)

Review the new cases with circuit review --judge <name>.`;
const compareUsage = 'Usage: circuit compare <left.json> <right.json> [--reporter terminal|json]';
const reviewUsage = `Usage: circuit review --judge <name> [--cases <path>]

Shows each unreviewed case in a judge's case file with its proposed verdict, then asks:
  a  accept the verdict and mark the case reviewed
  f  flip it between pass and fail, and mark the case reviewed
  s  skip it for now
  d  delete the case
  q  stop and save the answers so far

Options:
  --judge <name>   Review judges/<name>/cases.jsonl
  --cases <path>   Review another case file
  --blind          Decide pass, fail or ambiguous before seeing the proposal (named criteria require --judge)
                   To confirm an inconclusive proposal, use normal review without --blind.
  --ambiguous      Review only previously ambiguous cases

Answers can be piped on stdin, one per line. The end of input counts as q.`;
const testUsage = `Usage: circuit test [files] [options]

Circuit options:
  --mode mock|live           Run mode for every test
  --trials <n>               Trials per test (overrides test options)
  --min-pass-rate <0-1>      Pass rate a test needs
  --concurrency <n>          Trials of one test running at once
  --file-concurrency <n>     Test files running at once (use 1 for one local model)
  --timeout <ms>             Per-execution timeout
  --retries <n>              Extra attempts for infrastructure errors
  --reporter <list>          terminal, json, junit (comma-separated)
  --outputFile <path>        Write the machine reporter to a file
  --save-baseline <name>     Save results as a baseline
    --update-baseline        Replace that baseline if it exists
  --compare <name>           Compare with a saved baseline
  --rerun <report.json>      Rerun failed cases from a JSON report
    --include-errors, --include-inconclusive, --allow-fallback-ids
  --env-file <path>          Load environment variables before the run
  --circuit-config <path>    Config file (default circuit.config.ts)
  --verbose                  Print every count, both intervals and passing trials' evidence

Other options pass through to Vitest, for example -t <pattern>, --watch, --project <name>
and --no-file-parallelism. Run circuit test --help --vitest to list them. An option that looks
like a mistyped Circuit option stops the run.`;
/** Loads a dotenv file into process.env before config and test files are evaluated. */
function loadEnvFile() {
  const file = take('--env-file');
  if (file === undefined) return;
  if (!existsSync(file)) throw Error('Missing ' + file);
  process.loadEnvFile(file);
}
/** Checks a setting given as a flag, so the error names the flag and its value. */
function setting(name: string, text: string, value: CircuitConfig): CircuitConfig {
  try {
    return defineConfig(value);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const problems = error.issues.map((issue) => issue.message).join('. ');
    throw Error('Invalid ' + name + ' ' + JSON.stringify(text) + '. ' + problems, { cause: error });
  }
}
async function provenance() {
  let gitCommit = null;
  try {
    gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {}
  const lock = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'].find((p) => existsSync(p));
  const application = existsSync('package.json')
    ? (JSON.parse(await readFile('package.json', 'utf8')).version ?? null)
    : null;
  return {
    application,
    gitCommit,
    lockHash: lock ? fingerprint(await readFile(lock, 'utf8')) : null,
  };
}
async function main() {
  if (command === 'init') {
    if (args.includes('--help') || args.includes('-h')) return console.log(initUsage);
    const yes = flag('--yes');
    if (args.length) throw Error('Unknown option ' + args[0] + '. Run circuit help init.');
    const { askOnTerminal, canAsk, init } = await import('./commands/init/init.js');
    const interactive = canAsk({ stdin: process.stdin.isTTY, stdout: process.stdout.isTTY }, process.env.CI);
    await init(process.cwd(), { yes, ...(interactive ? { ask: askOnTerminal } : {}) });
    return;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    const topics: Record<string, string> = { init: initUsage, test: testUsage, generate: generateUsage, review: reviewUsage, compare: compareUsage };
    console.log(topics[args[0] ?? ''] ?? usage);
    return;
  }
  if ((command === 'test' || command === 'list') && (args.includes('--help') || args.includes('-h'))) {
    if (args.includes('--vitest')) printVitestHelp();
    else console.log(testUsage);
    return;
  }
  if ((command === 'generate' || command === 'review') && (args.includes('--help') || args.includes('-h'))) {
    console.log(command === 'generate' ? generateUsage : reviewUsage);
    return;
  }
  if (command === 'compare') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(compareUsage);
      return;
    }
    const reporter = take('--reporter') ?? 'terminal';
    const unknown = args.find(a => a.startsWith('-'));
    if (unknown) throw Error('Unknown option ' + unknown + '. Run circuit compare --help.');
    if (args.length !== 2) throw Error('Specify exactly two JSON test reports.');
    const { compareCommand } = await import('./commands/compare.js');
    await compareCommand(args[0]!, args[1]!, reporter);
    return;
  }
  loadEnvFile();
  const project = await loadProjectConfig(take('--circuit-config'));
  redaction = project.redaction ?? {};
  if (command === 'generate') {
    const judge = take('--judge');
    if (!judge) throw Error('Specify --judge <name>. Run circuit generate --help.');
    const criteria: string[] = [];
    for (let key = take('--criterion'); key !== undefined; key = take('--criterion')) criteria.push(key);
    const number = (value?: string) => (value === undefined ? undefined : Number(value));
    const options = {
      judge,
      from: take('--from'),
      variants: number(take('--variants')),
      criteria,
      out: take('--out'),
      generator: take('--generator'),
      maxCalls: number(take('--max-calls')),
      project,
    };
    if (args.length) throw Error('Unknown option ' + args[0] + '. Run circuit generate --help.');
    // Loaded on demand, so test runs don't pay for the generator and its providers.
    const { generateCommand } = await import('./commands/generate.js');
    await generateCommand(options);
    return;
  }
  if (command === 'review') {
    const options = { judge: take('--judge'), cases: take('--cases'), blind: flag('--blind'), ambiguous: flag('--ambiguous'), project };
    if (args.length) throw Error('Unknown option ' + args[0] + '. Run circuit review --help.');
    const { reviewCommand } = await import('./commands/review.js');
    await reviewCommand(options);
    return;
  }
  if (command === 'diff') {
    const [left, right] = args;
    if (!left || !right || args.length !== 2) throw Error('Specify exactly two execution artifacts.');
    const [a, b] = await Promise.all([loadExecutions(left), loadExecutions(right)]);
    if (a.length !== 1 || b.length !== 1) throw Error('Expected one execution per artifact.');
    const result = compareTraces(a[0]!, b[0]!, { ...redaction, ignoreState: project.state?.ignore });
    console.log(JSON.stringify(redactRecord(result, redaction), null, 2));
    process.exitCode = exitCode([result.verdict]);
    return;
  }
  if (command === 'inspect' || command === 'replay') {
    const check = take('--check'),
      reporter = command === 'replay' ? take('--reporter') : undefined,
      file = args.shift();
    if (!file || args.length) throw Error('Specify an execution artifact.');
    if (command === 'replay') return replayCommand(file, check, reporter, redaction);
    await lstat(file);
    for (const raw of await loadExecutions(file))
      console.log(JSON.stringify(safeEvidence(raw, redaction), null, 2));
    return;
  }
  if (command !== 'test' && command !== 'list')
    throw Error('Unknown command ' + command + '. Run circuit --help.');
  const rerun = take('--rerun');
  const includeErrors = flag('--include-errors');
  const verbose = flag('--verbose');
  const includeInconclusive = flag('--include-inconclusive');
  const allowFallback = flag('--allow-fallback-ids');
  if ((includeErrors || includeInconclusive || allowFallback) && !rerun)
    throw Error('Rerun flags require --rerun.');
  if (rerun && command !== 'test') throw Error('--rerun requires the test command.');
  const cli: CircuitConfig = {};
  for (const [key, flag] of [
    ['trials', '--trials'],
    ['minPassRate', '--min-pass-rate'],
    ['timeout', '--timeout'],
    ['retries', '--retries'],
    ['concurrency', '--concurrency'],
    ['fileConcurrency', '--file-concurrency'],
  ] as const) {
    const value = take(flag);
    if (value !== undefined) Object.assign(cli, setting(flag, value, { [key]: Number(value) }));
  }
  const mode = take('--mode');
  if (mode) Object.assign(cli, setting('--mode', mode, { mode: mode as Config['mode'] }));
  const format = take('--reporter');
  if (format)
    Object.assign(cli, setting('--reporter', format, { reporters: format.split(',') as Config['reporters'] }));
  const target = take('--outputFile') ?? take('--output-file'),
    save = take('--save-baseline'),
    update = flag('--update-baseline'),
    compare = take('--compare');
  if (update && !save) throw Error('--update-baseline requires --save-baseline.');
  // A rerun would replace a full baseline with a partial one.
  if (update && rerun) throw Error('--update-baseline cannot be used with --rerun, which runs only the selected cases.');
  const passed = passedToVitest(args);
  if (passed.length) console.error('Passed to Vitest: ' + passed.join(', '));
  const config = resolveConfig(project, cli);
  if (command === 'test' && config.baselineChecks && !compare)
    throw Error('baselineChecks requires --compare.');
  if (target && config.reporters.filter((v) => v !== 'terminal').length !== 1)
    throw Error('Select one machine reporter for --outputFile.');
  const baselines =
    command === 'test'
      ? await openBaselines({
          directory: config.directory, save, update, compare, checks: config.baselineChecks, ignoreState: config.state.ignore,
        })
      : undefined;
  const coordinator =
    command === 'test' && needsBudgetCoordinator(config.runBudget) ? await startBudgetCoordinator(config.runBudget) : undefined;
  // Test workers read their settings from here; rerun adds its selection before the run.
  const settings: WorkerSettings = {
    runBudgetEndpoint: coordinator?.endpoint,
    project,
    cli,
    metadata: await provenance(),
  };
  process.env.CIRCUIT_SETTINGS = JSON.stringify(settings);
  const runner = createVitestRunner({
    args,
    include: config.include,
    exclude: config.exclude,
    fileConcurrency: config.fileConcurrency,
    isolation: config.isolation,
  });
  if (rerun && runner.watch) throw Error('--rerun cannot be used with --watch.');
  if (command === 'list') {
    try {
      const result = await runner.collect('selected');
      const cases = result.cases.filter((t) => t.mode !== 'skip');
      if (!cases.length || result.errors.length) process.exitCode = 2;
      const safeCases = cases.map((c) => ({
        file: redact(c.file, redaction),
        name: redact(c.fullName, redaction),
      }));
      console.log(
        config.reporters.includes('json')
          ? JSON.stringify(safeCases)
          : safeCases.map((c) => c.file + ' > ' + c.name).join('\n'),
      );
    } finally {
      await runner.close();
    }
    return;
  }
  let code = 2;
  let rerunInfo: { selectedIds: string[]; warnings: string[] } | undefined;
  const writeOutput = async (content: string) => {
    if (!target) return console.log(content);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  };
  let startedAt = performance.now();
  // Any explicit file limit means the user has chosen, so the note only shows when nothing is set,
  // and only the terminal report prints it.
  let overlapNoteShown =
    !config.reporters.includes('terminal') || config.fileConcurrency !== undefined || limitsFileParallelism(args);
  const listener: RunListener = {
    onRunStart() {
      startedAt = performance.now();
      coordinator?.reset();
    },
    async onRunEnd(result, interrupted) {
      const report = collectReport(result, redaction);
      if (coordinator) report.runBudget = coordinator.snapshot();
      if (rerunInfo) Object.assign(report, { rerun: rerunInfo });
      const pattern = runner.namePattern;
      if (
        pattern &&
        report.cases.every((c) => c.verdict === 'skip') &&
        !report.cases.some((c) => new RegExp(pattern, 'i').test(c.name))
      ) {
        report.errors.push('No tests selected.');
        report.exitCode = 2;
      }
      if (interrupted) report.exitCode = 2;
      baselines?.compare(report);
      const pending = baselines?.prepare(report, interrupted);
      const note = overlapNoteShown
        ? undefined
        : liveOverlapNote(report, { saving: !!pending && 'data' in pending, compared: !!compare });
      // Watch mode reruns: say it once per process.
      if (note) overlapNoteShown = true;
      for (const format of config.reporters) {
        if (format === 'terminal')
          console.log(terminal(report, { verbose, durationMs: performance.now() - startedAt, notes: note ? [note] : [] }));
        else await writeOutput(format === 'json' ? JSON.stringify(report, null, 2) : junit(report));
      }
      code = report.exitCode;
      if (baselines && pending) {
        const { message, failed } = await baselines.write(pending);
        // Later watch reruns are never saved, so say how to get another chance.
        const retry = runner.watch && ('reason' in pending || failed) ? ' Restart the command to try again.' : '';
        // On stderr, so a machine report on stdout stays parseable.
        console.error(redact(message + retry, redaction));
        if (failed) code = 2;
      }
      process.exitCode = code;
    },
  };
  if (rerun) {
    let warnings: string[] = [];
    try {
      const rows = parseRerun(JSON.parse(await readFile(rerun, 'utf8')), includeErrors, includeInconclusive);
      // Collect the unfiltered universe to distinguish excluded cases from missing cases.
      const all = await runner.collect('all');
      if (all.errors.length) throw Error('Failed to collect current tests for rerun preflight.');
      const selection = await runner.collect('selected');
      if (selection.errors.length) throw Error('Failed to collect filtered tests for rerun preflight.');
      const filtered = selection.cases.filter((t) => t.state !== 'skipped');
      const result = selectRerun(rows, all.cases, filtered, allowFallback);
      warnings = result.warnings;
      for (const warning of result.warnings) console.error(redact('WARNING ' + warning, redaction));
      if (result.diagnostics.length) throw Error(result.diagnostics.join('\n'));
      rerunInfo = redactRecord({ selectedIds: result.selected.map((s) => s.row.id), warnings: result.warnings }, redaction) as typeof rerunInfo;
      settings.selection = rerunSelectionMetadata(result.selected);
      process.env.CIRCUIT_SETTINGS = JSON.stringify(settings);
      await selection.runCases(result.selected.map((s) => s.test), listener);
    } catch (error) {
      const message = redact(readableError(error), redaction);
      console.error(message);
      if (config.reporters.includes('json'))
        await writeOutput(JSON.stringify(redactRecord({ version: 1, cases: [], errors: [message], exitCode: 2,
          rerun: { selectedIds: [], warnings } }, redaction), null, 2));
      code = 2;
    } finally {
      await runner.close();
    }
    process.exitCode = code;
    return;
  }
  const handle = await runner.run(listener);
  if (!runner.watch) {
    await coordinator?.close();
    process.exitCode = code;
    return;
  }
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await handle.close();
    await coordinator?.close();
    process.exitCode = code;
    process.stdin.pause();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (!process.stdin.isTTY) {
    process.stdin.on('data', (chunk) => {
      if (String(chunk).trim() === 'q') void stop();
    });
  }
}
main().catch((error) => {
  console.error(redact(readableError(error), redaction));
  process.exitCode = 2;
});
