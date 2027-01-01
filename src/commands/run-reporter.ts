import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { openBaselines } from '../baseline-files.js';
import { errorMessage } from '../records.js';
import { redact, type Redaction } from '../redaction.js';
import { collectReport, junit, terminal, type CaseReport, type RunReport } from '../run-report.js';
import type { serveRunBudget } from '../run-budget-ipc.js';
import type { ReportOutput } from './report-outputs.js';
import type { RunListener, RunnerResult, TestRunner } from '../runner/types.js';

/**
 * Prints a report or writes it to its file. False when the file can't be written: that is said on
 * stderr rather than thrown, so the other reports and the baseline of a finished run are kept.
 */
export async function writeOutput(
  { format, path }: ReportOutput,
  content: string,
  redaction: Redaction,
): Promise<boolean> {
  if (!path) {
    console.log(content);
    return true;
  }
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return true;
  } catch (error) {
    console.error(redact('The ' + format + ' report was not written: ' + errorMessage(error), redaction));
    return false;
  }
}

export interface ReporterOptions {
  outputs: readonly ReportOutput[];
  verbose: boolean;
  redaction: Redaction;
  runner: TestRunner;
  baselines: Awaited<ReturnType<typeof openBaselines>>;
  runBudget?: Awaited<ReturnType<typeof serveRunBudget>>;
  /** Called before each run after the first one. */
  onRerun: () => Promise<void>;
}

/** Reports each run, compares it with a baseline and saves it as one. */
export class RunReporter implements RunListener {
  /** Of the last run. A run that never ended is an error. */
  exitCode = 2;
  /** Which cases `--rerun` selected. */
  selection?: { selectedIds: string[]; warnings: string[] };
  private runs = 0;
  private startedAt?: string;
  /** Measures the time, because the clock behind `startedAt` can be set while a run goes on. */
  private timer = performance.now();

  constructor(private readonly options: ReporterOptions) {}

  async onRunStart() {
    // With --watch, a rerun starts because files changed.
    if (this.runs++) await this.options.onRerun();
    this.startedAt = new Date().toISOString();
    this.timer = performance.now();
  }

  async onRunEnd(result: RunnerResult, interrupted: boolean) {
    const { baselines } = this.options;
    const { report, leftOut } = this.report(result);
    if (interrupted) report.exitCode = 2;
    baselines?.compare(report);
    // A baseline can predate the project's current secrets. Keep its IDs intact for matching.
    for (const entry of report.comparison ?? []) {
      const { before } = entry;
      if (before) entry.before = { ...before, name: String(redact(before.name, this.options.redaction)) };
    }
    const pending = baselines?.prepare(report, interrupted);
    const written = await this.write(report, leftOut);
    this.exitCode = written ? report.exitCode : 2;
    if (baselines && pending) {
      const { message, failed } = await baselines.write(pending);
      // Later watch reruns are never saved, so say how to get another chance.
      const retry =
        this.options.runner.watch && ('reason' in pending || failed) ? ' Restart the command to try again.' : '';
      // On stderr, so a machine report on stdout stays parseable.
      console.error(redact(message + retry, this.options.redaction));
      if (failed) this.exitCode = 2;
    }
    process.exitCode = this.exitCode;
  }

  private report(result: RunnerResult) {
    const { redaction, runBudget, runner } = this.options;
    const report: RunReport = {
      ...collectReport(result, redaction),
      startedAt: this.startedAt,
      durationMs: performance.now() - this.timer,
    };
    if (runBudget) report.runBudget = runBudget.snapshot();
    if (this.selection) Object.assign(report, { rerun: this.selection });
    const pattern = runner.namePattern;
    // By the runner's own names, because redaction can change the ones in the report.
    const unmatched = result.cases.map((test) => !!pattern && !new RegExp(pattern).test(test.fullName));
    if (report.cases.length && report.cases.every((c) => c.verdict === 'skip'))
      report.errors.push(unmatched.every(Boolean) ? 'No tests selected.' : 'All selected tests were skipped.');
    // The report has the runner's cases in the same order.
    const leftOut = report.cases.filter(
      (c, index) => c.verdict === 'skip' && unmatched[index] && result.cases[index]!.registration?.runnable,
    );
    return { report, leftOut: new Set(leftOut) };
  }

  /** True when every report was written. */
  private async write(report: RunReport, leftOut: ReadonlySet<CaseReport>) {
    const { outputs, verbose, redaction } = this.options;
    const render = {
      terminal: () => terminal(report, { verbose, durationMs: report.durationMs, leftOut }),
      json: () => JSON.stringify(report),
      junit: () => junit(report),
    };
    let written = true;
    for (const output of outputs) written = (await writeOutput(output, render[output.format](), redaction)) && written;
    return written;
  }
}
