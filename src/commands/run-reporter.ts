import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { openBaselines } from '../baseline-files.js';
import type { Config } from '../config.js';
import { redact, type Redaction } from '../redaction.js';
import { collectReport, junit, terminal, type RunReport } from '../report.js';
import type { serveRunBudget } from '../run-budget-ipc.js';
import type { RunListener, RunnerResult, TestRunner } from '../runner/types.js';

/** Writes a machine report to `target`, or to stdout without one. */
export async function writeOutput(target: string | undefined, content: string) {
  if (!target) return console.log(content);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

export interface ReporterOptions {
  reporters: Config['reporters'];
  target?: string;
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
  private startedAt = performance.now();

  constructor(private readonly options: ReporterOptions) {}

  async onRunStart() {
    // With --watch, a rerun starts because files changed.
    if (this.runs++) await this.options.onRerun();
    this.startedAt = performance.now();
    this.options.runBudget?.reset();
  }

  async onRunEnd(result: RunnerResult, interrupted: boolean) {
    const { baselines } = this.options;
    const report = this.report(result);
    if (interrupted) report.exitCode = 2;
    baselines?.compare(report);
    const pending = baselines?.prepare(report, interrupted);
    await this.write(report);
    this.exitCode = report.exitCode;
    if (baselines && pending) {
      const { message, failed } = await baselines.write(pending);
      // Later watch reruns are never saved, so say how to get another chance.
      const retry = this.options.runner.watch && ('reason' in pending || failed) ? ' Restart the command to try again.' : '';
      // On stderr, so a machine report on stdout stays parseable.
      console.error(redact(message + retry, this.options.redaction));
      if (failed) this.exitCode = 2;
    }
    process.exitCode = this.exitCode;
  }

  private report(result: RunnerResult): RunReport {
    const { redaction, runBudget, runner } = this.options;
    const report: RunReport = { ...collectReport(result, redaction), durationMs: performance.now() - this.startedAt };
    if (runBudget) report.runBudget = runBudget.snapshot();
    if (this.selection) Object.assign(report, { rerun: this.selection });
    const pattern = runner.namePattern;
    if (
      pattern &&
      report.cases.every((c) => c.verdict === 'skip') &&
      !report.cases.some((c) => new RegExp(pattern, 'i').test(c.name))
    ) {
      report.errors.push('No tests selected.');
      report.exitCode = 2;
    }
    return report;
  }

  private async write(report: RunReport) {
    const { reporters, target, verbose } = this.options;
    for (const format of reporters) {
      if (format === 'terminal') console.log(terminal(report, { verbose, durationMs: report.durationMs }));
      else await writeOutput(target, format === 'json' ? JSON.stringify(report) : junit(report));
    }
  }
}
