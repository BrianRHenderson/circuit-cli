// Collects a judge test's outcomes and writes them as a calibration report after the cases run.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { calibrationReportFromRows, serializeCalibrationReport, type CalibrationResultRow } from './calibration.js';
import type { Criterion } from './evaluation.js';
import type { JudgeCaseRun } from './judge-case-run.js';
import type { JudgeCase } from './judge-cases.js';
import type { AppealMode } from './judge-modes.js';
import type { AnyJudge } from './judge-shape.js';
import type { Redaction } from './redaction.js';
import { fingerprint, type Execution } from './records.js';

export class CalibrationCollector {
  private readonly rows = new Map<string, CalibrationResultRow>();
  /** The report is written after the cases, outside their scope, so their policy is kept here. */
  private redaction?: Redaction;

  constructor(
    private readonly judge: AnyJudge,
    private readonly mode: AppealMode,
    private readonly target: string,
    private readonly evaluatorVersion?: string,
  ) {}

  /** Keeps a case's latest run. A retried case replaces its earlier attempt. */
  add(item: JudgeCase, requirement: Criterion, record: Execution, run: JudgeCaseRun, redaction?: Redaction) {
    this.redaction = redaction;
    this.rows.set(item.id, {
      caseId: item.id,
      criterion: requirement.criterion,
      requirementHash: fingerprint(requirement),
      recordingHash: fingerprint(record),
      expected: item.expected,
      critical: !!requirement.critical,
      results: run.results,
      evaluatorMetadata: run.findings.map((finding) => finding.evaluator),
    });
  }

  /** Writes the report in case-file order. Does nothing when no case ran. */
  async write(order: readonly JudgeCase[]) {
    const rows = order.flatMap((item) => (this.rows.has(item.id) ? [this.rows.get(item.id)!] : []));
    if (!rows.length) return;
    const report = calibrationReportFromRows(rows, this.evaluatorVersion ?? this.defaultVersion(rows), this.redaction);
    const path = resolve(this.target);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, serializeCalibrationReport(report), 'utf8');
  }

  private defaultVersion(rows: readonly CalibrationResultRow[]) {
    const models = [...new Set(rows.flatMap((row) => row.evaluatorMetadata.map((m) => `${m.provider}/${m.model}`)))];
    const hash = fingerprint({ instructions: this.judge.instructions ?? null, rubric: this.judge.rubric, models });
    const label = this.mode === 'pipeline' ? this.judge.name : `${this.judge.name} appeal:${this.mode}`;
    return `${label} ${models.join(', ') || 'unknown'} ${hash.slice(0, 12)}`;
  }
}
