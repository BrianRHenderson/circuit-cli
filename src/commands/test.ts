import { readFile } from 'node:fs/promises';
import { baselinePath, openBaselines } from '../baseline-files.js';
import type { Config } from '../config.js';
import { readableError } from '../readable-error.js';
import { redact, redactRecord, type Redaction } from '../redaction.js';
import { REPORT_VERSION } from '../report-version.js';
import { parseRerun, rerunSelectionMetadata, selectRerun } from '../rerun.js';
import { serveRunBudget } from '../run-budget-ipc.js';
import { hasRunBudgetLimits } from '../run-budget.js';
import { reportOutputs, type ReportOutput } from './report-outputs.js';
import { RunReporter, writeOutput } from './run-reporter.js';
import { isSameFile } from './same-file.js';
import { passedOptions, testFlags, vitestHelp, type TestInput } from './test-flags.js';
import { prepareRun, type PreparedRun } from './test-run.js';
import { defineCommand } from './types.js';

/** Refuses flags that make no sense together. */
function checkFlags(flags: TestInput['flags']) {
  const rerun = flags.has('--rerun');
  if (
    !rerun &&
    (flags.has('--include-errors') || flags.has('--include-inconclusive') || flags.has('--allow-fallback-ids'))
  )
    throw Error('Rerun flags require --rerun.');
  if (!flags.has('--update-baseline')) return;
  if (!flags.has('--save-baseline')) throw Error('--update-baseline requires --save-baseline.');
  // A rerun would replace a full baseline with a partial one.
  if (rerun) throw Error('--update-baseline cannot be used with --rerun, which runs only the selected cases.');
}

function checkConfig(config: Config, flags: TestInput['flags']) {
  if (config.baselineChecks && !flags.has('--compare') && !flags.has('--save-baseline'))
    throw Error('baselineChecks needs a baseline: add --compare, or --save-baseline to save one.');
}

/** Finds the cases that `--rerun` selects among the current tests, and runs them. */
async function selectAndRun(
  file: string,
  flags: TestInput['flags'],
  prepared: PreparedRun,
  reporter: RunReporter,
  redaction: Redaction,
  warnings: string[],
) {
  const { runner, root, updateSettings } = prepared;
  const rows = parseRerun(
    JSON.parse(await readFile(file, 'utf8')),
    flags.has('--include-errors'),
    flags.has('--include-inconclusive'),
  );
  // Collect the unfiltered universe to distinguish excluded cases from missing cases.
  const all = await runner.collect('all');
  if (all.errors.length) throw Error('Failed to collect current tests for rerun preflight.');
  const current = await runner.collect('selected');
  if (current.errors.length) throw Error('Failed to collect filtered tests for rerun preflight.');
  const filtered = current.cases.filter((test) => test.state !== 'skipped');
  const result = selectRerun(rows, all.cases, filtered, flags.has('--allow-fallback-ids'), root);
  warnings.push(...result.warnings);
  for (const warning of warnings) console.error(redact('WARNING ' + warning, redaction));
  if (result.diagnostics.length) throw Error(result.diagnostics.join('\n'));
  reporter.selection = redactRecord(
    { selectedIds: result.selected.map((s) => s.row.id), warnings },
    redaction,
  ) as RunReporter['selection'];
  updateSettings({ selection: rerunSelectionMetadata(result.selected, root) });
  await current.runCases(
    result.selected.map((s) => s.test),
    reporter,
  );
}

/** Runs `--rerun`. A failure before the run still gives a JSON report, for the tool that asked for one. */
async function rerunCases(
  file: string,
  { flags, redaction }: TestInput,
  prepared: PreparedRun,
  reporter: RunReporter,
  outputs: readonly ReportOutput[],
) {
  const warnings: string[] = [];
  try {
    await selectAndRun(file, flags, prepared, reporter, redaction, warnings);
  } catch (error) {
    const message = redact(readableError(error), redaction);
    console.error(message);
    reporter.exitCode = 2;
    const report = {
      version: REPORT_VERSION,
      cases: [],
      errors: [message],
      exitCode: 2,
      rerun: { selectedIds: [], warnings },
    };
    for (const output of outputs.filter(({ format }) => format === 'json'))
      await writeOutput(output, JSON.stringify(redactRecord(report, redaction)), redaction);
  } finally {
    await prepared.runner.close();
  }
}

/** Keeps watching until a signal, or `q` on an input that isn't a terminal. Vitest handles a terminal's keys. */
function stopOnRequest(stop: () => Promise<void>) {
  let stopping = false;
  const once = async () => {
    if (stopping) return;
    stopping = true;
    await stop();
    process.stdin.pause();
  };
  process.once('SIGINT', once);
  process.once('SIGTERM', once);
  if (!process.stdin.isTTY)
    process.stdin.on('data', (chunk) => {
      if (String(chunk).trim() === 'q') void once();
    });
}

export const testCommand = defineCommand({
  name: 'test',
  usage: '[files] [options]',
  summary: 'Run Circuit tests (the default command)',
  flags: testFlags,
  notes: `Run some of the tests and keep a report, then run only its failures again:
  npx circuit test -t "refunds" --output json=failures.json
  npx circuit test --rerun failures.json
A rerun uses the current settings. Add --include-errors or --include-inconclusive to run those
cases too. Run the whole suite once they pass.

${passedOptions('test')}`,
  project: true,
  passesFlags: true,
  engineHelp: vitestHelp,
  async run(input) {
    const { flags, redaction } = input;
    checkFlags(flags);
    const prepared = await prepareRun(input);
    const { config, runner, updateSettings } = prepared;
    checkConfig(config, flags);
    const outputs = reportOutputs(config.reporters, flags);
    const rerun = flags.value('--rerun');
    if (rerun && runner.watch) throw Error('--rerun cannot be used with --watch.');
    const save = flags.value('--save-baseline');
    const compare = flags.value('--compare');
    for (const name of [save, compare]) {
      if (!name) continue;
      const path = baselinePath(config.directory, name);
      for (const output of outputs)
        if (output.path && isSameFile(output.path, path))
          throw Error(`Report output ${output.path} is the same file as baseline ${name}. Use another path.`);
    }
    const baselines = await openBaselines({
      directory: config.directory,
      save,
      update: flags.has('--update-baseline'),
      compare,
      checks: config.baselineChecks,
    });
    const runBudget = hasRunBudgetLimits(config.runBudget) ? await serveRunBudget(config.runBudget) : undefined;
    updateSettings({ runBudgetEndpoint: runBudget?.endpoint });
    const reporter = new RunReporter({
      outputs,
      verbose: flags.has('--verbose'),
      redaction,
      runner,
      baselines,
      runBudget,
      async onRerun() {
        if (runBudget) {
          runBudget.reset();
          updateSettings({ runBudgetEndpoint: runBudget.endpoint });
        }
        await prepared.refreshProvenance();
      },
    });
    const finish = async () => {
      await runBudget?.close();
      process.exitCode = reporter.exitCode;
    };
    if (rerun) {
      await rerunCases(rerun, input, prepared, reporter, outputs);
      return finish();
    }
    const handle = await runner.run(reporter);
    if (!runner.watch) return finish();
    stopOnRequest(async () => {
      await handle.close();
      await finish();
    });
  },
});
