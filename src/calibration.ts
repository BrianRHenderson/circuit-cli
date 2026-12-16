import { z } from 'zod';
import { calibrate, type CalibrationCase, type Evaluator } from './evaluation.js';
import { redactRecord, type Redaction } from './redaction.js';

const text = z.string().trim().min(1);
const verdict = z.enum(['pass', 'fail', 'inconclusive']);
const outcome = z.enum(['pass', 'fail', 'inconclusive', 'error']);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.int().nonnegative();
const countsSchema = z.strictObject({
  pass: count,
  fail: count,
  inconclusive: count,
  errors: count,
  disagreements: count,
  inconsistentVerdicts: count,
  criticalFalsePasses: count,
});
const rowSchema = z.strictObject({
  caseId: text,
  criterion: text,
  requirementHash: hash,
  recordingHash: hash,
  expected: verdict,
  critical: z.boolean(),
  results: z.array(outcome).min(1),
  counts: countsSchema,
  criticalFalsePassIndices: z.array(z.int().nonnegative()),
  evaluatorMetadata: z.array(z.strictObject({ provider: text, model: text, version: text.optional() })),
});
const reportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  evaluatorVersion: text,
  rows: z.array(rowSchema).min(1),
});
export type CalibrationReport = z.infer<typeof reportSchema>;
type Row = CalibrationReport['rows'][number];

function metrics(row: Pick<Row, 'results' | 'expected' | 'critical'>) {
  const results = row.results;
  const indices = results.flatMap((result, index) =>
    row.critical && row.expected === 'fail' && result === 'pass' ? [index] : [],
  );
  const verdicts = results.filter((result) => result !== 'error');
  return {
    counts: {
      pass: results.filter((result) => result === 'pass').length,
      fail: results.filter((result) => result === 'fail').length,
      inconclusive: results.filter((result) => result === 'inconclusive').length,
      errors: results.length - verdicts.length,
      disagreements: verdicts.filter((result) => result !== row.expected).length,
      inconsistentVerdicts: new Set(verdicts).size > 1 ? 1 : 0,
      criticalFalsePasses: indices.length,
    },
    criticalFalsePassIndices: indices,
  };
}
function key(row: Pick<Row, 'caseId' | 'criterion'>) {
  return JSON.stringify([row.caseId, row.criterion]);
}
function validate(value: unknown): CalibrationReport {
  const report = reportSchema.parse(value);
  const seen = new Set<string>();
  const recordings = new Map<string, string>();
  for (const row of report.rows) {
    if (recordings.has(row.caseId) && recordings.get(row.caseId) !== row.recordingHash)
      throw Error('A calibration reference must have one recording.');
    recordings.set(row.caseId, row.recordingHash);
    if (seen.has(key(row))) throw Error('Duplicate calibration reference and criterion.');
    seen.add(key(row));
    const computed = metrics(row);
    if (
      (Object.keys(computed.counts) as (keyof Row['counts'])[]).some(
        (field) => row.counts[field] !== computed.counts[field],
      ) ||
      JSON.stringify(row.criticalFalsePassIndices) !== JSON.stringify(computed.criticalFalsePassIndices)
    )
      throw Error('Calibration report counts do not match outcomes.');
    if (row.evaluatorMetadata.length !== row.results.length - row.counts.errors)
      throw Error('Calibration evaluator metadata does not match outcomes.');
  }
  return report;
}

/** One reference case's outcomes, before redaction and counting. `calibrate` returns these rows. */
export interface CalibrationResultRow {
  caseId: string;
  criterion: string;
  requirementHash: string;
  recordingHash: string;
  expected: Row['expected'];
  critical: boolean;
  results: Row['results'];
  evaluatorMetadata: Row['evaluatorMetadata'];
}

/** Check IDs before redaction can merge two of them, and before any evaluator call is made. */
function checkReferences(rows: readonly { id: string; criterion: string }[], redaction?: Redaction) {
  const keys = new Set<string>();
  const referenceIds = new Map<string, string>();
  for (const item of rows) {
    const originalId = text.parse(item.id);
    const caseId = text.parse(redactRecord(originalId, redaction));
    if (referenceIds.has(caseId) && referenceIds.get(caseId) !== originalId)
      throw Error('Redaction would merge calibration reference IDs.');
    referenceIds.set(caseId, originalId);
    const criterion = text.parse(redactRecord(text.parse(item.criterion), redaction));
    const identity = key({ caseId, criterion });
    if (keys.has(identity)) throw Error('Duplicate calibration reference and criterion.');
    keys.add(identity);
  }
}

/**
 * Builds a report from outcomes you already have, such as a `test.judge` run's. Redacts IDs,
 * criteria and evaluator names, and computes the counts.
 */
export function calibrationReportFromRows(
  results: readonly CalibrationResultRow[],
  evaluatorVersion: string,
  redaction?: Redaction,
): CalibrationReport {
  const safeVersion = text.parse(redactRecord(evaluatorVersion, redaction));
  checkReferences(
    results.map((row) => ({ id: row.caseId, criterion: row.criterion })),
    redaction,
  );
  const rows = results.map((row) => {
    const safe = redactRecord(
      {
        caseId: row.caseId,
        criterion: row.criterion,
        evaluatorMetadata: row.evaluatorMetadata,
      },
      redaction,
    ) as Pick<Row, 'caseId' | 'criterion' | 'evaluatorMetadata'>;
    const base = {
      ...safe,
      requirementHash: row.requirementHash,
      recordingHash: row.recordingHash,
      expected: row.expected,
      critical: row.critical,
      results: row.results,
    };
    return { ...base, ...metrics(base) };
  });
  return validate({ schemaVersion: 1, evaluatorVersion: safeVersion, rows });
}

/** Create an exportable report. Case IDs must be stable across evaluator versions. */
export async function createCalibrationReport(
  cases: CalibrationCase[],
  evaluator: Evaluator,
  evaluatorVersion: string,
  repeats = 2,
  redaction?: Redaction,
): Promise<CalibrationReport> {
  text.parse(redactRecord(evaluatorVersion, redaction));
  checkReferences(
    cases.map((item) => ({ id: item.id as string, criterion: item.requirement.criterion })),
    redaction,
  );
  const result = await calibrate(cases, evaluator, repeats);
  return calibrationReportFromRows(result.rows, evaluatorVersion, redaction);
}

export function serializeCalibrationReport(report: CalibrationReport): string {
  return JSON.stringify(validate(report), null, 2) + '\n';
}
export function parseCalibrationReport(json: string): CalibrationReport {
  return validate(JSON.parse(json));
}

/** Compare validated reports. Deltas are right minus left; repeat indices are zero-based. */
export function compareCalibrationReports(leftInput: unknown, rightInput: unknown) {
  const left = validate(leftInput),
    right = validate(rightInput);
  const leftRows = new Map(left.rows.map((row) => [key(row), row]));
  const rightRows = new Map(right.rows.map((row) => [key(row), row]));
  const identity = (row: Row) => ({
    caseId: row.caseId,
    criterion: row.criterion,
  });
  const order = (a: Row, b: Row) => key(a).localeCompare(key(b));
  const added = right.rows
    .filter((row) => !leftRows.has(key(row)))
    .sort(order)
    .map(identity);
  const removed = left.rows
    .filter((row) => !rightRows.has(key(row)))
    .sort(order)
    .map(identity);
  const paired = left.rows
    .filter((row) => rightRows.has(key(row)))
    .sort(order)
    .map((row) => {
      const other = rightRows.get(key(row))!;
      const delta = Object.fromEntries(
        Object.keys(row.counts).map((name) => {
          const field = name as keyof Row['counts'];
          return [name, other.counts[field] - row.counts[field]];
        }),
      ) as Row['counts'];
      return {
        ...identity(row),
        left: row.counts,
        right: other.counts,
        delta,
        leftRepeats: row.results.length,
        rightRepeats: other.results.length,
        leftCriticalFalsePassIndices: row.criticalFalsePassIndices,
        rightCriticalFalsePassIndices: other.criticalFalsePassIndices,
      };
    });
  const changedCriterionSets = [...new Set(left.rows.map((row) => row.caseId))]
    .filter((caseId) => right.rows.some((row) => row.caseId === caseId))
    .sort()
    .flatMap((caseId) => {
      const before = left.rows
        .filter((row) => row.caseId === caseId)
        .map((row) => row.criterion)
        .sort();
      const after = right.rows
        .filter((row) => row.caseId === caseId)
        .map((row) => row.criterion)
        .sort();
      return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ caseId, left: before, right: after }];
    });
  const matched = left.rows.filter((row) => rightRows.has(key(row))).sort(order);
  const changedCriteria = matched
    .filter(
      (row) =>
        row.requirementHash !== rightRows.get(key(row))!.requirementHash ||
        row.critical !== rightRows.get(key(row))!.critical,
    )
    .map(identity);
  const changedExpectations = matched
    .filter((row) => row.expected !== rightRows.get(key(row))!.expected)
    .map(identity);
  const recordingWarnings = matched
    .filter((row) => row.recordingHash !== rightRows.get(key(row))!.recordingHash)
    .map(identity);
  const unequalRepeats = paired
    .filter((row) => row.leftRepeats !== row.rightRepeats)
    .map(({ caseId, criterion }) => ({ caseId, criterion }));
  const overallDelta =
    added.length ||
    removed.length ||
    changedCriteria.length ||
    changedExpectations.length ||
    unequalRepeats.length
      ? null
      : paired.reduce(
          (total, row) => {
            for (const field of Object.keys(total) as (keyof Row['counts'])[])
              total[field] += row.delta[field];
            return total;
          },
          {
            pass: 0,
            fail: 0,
            inconclusive: 0,
            errors: 0,
            disagreements: 0,
            inconsistentVerdicts: 0,
            criticalFalsePasses: 0,
          },
        );
  return {
    leftVersion: left.evaluatorVersion,
    rightVersion: right.evaluatorVersion,
    added,
    removed,
    changedCriteria,
    changedCriterionSets,
    changedExpectations,
    recordingWarnings,
    unequalRepeats,
    paired,
    overallDelta,
  };
}
