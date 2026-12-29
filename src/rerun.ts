import { z } from 'zod';
import type { WorkerSettings } from './worker-settings.js';
import { hasInconsistentId, stableId } from './identity.js';
import { REPORT_VERSIONS } from './report-version.js';
import { ENGINE_ID_SOURCE, type RunnerCase } from './runner/types.js';

// Parse only selection fields. The report is never used as configuration.
const reportSchema = z.object({
  // Version 1 holds the same selection fields, so an older report can still be rerun.
  version: z.literal(REPORT_VERSIONS),
  cases: z.array(
    z.object({
      id: z.string().min(1),
      idSource: z.enum(['stable', ENGINE_ID_SOURCE]).optional(),
      verdict: z.enum(['pass', 'fail', 'error', 'inconclusive', 'skip']),
      report: z
        .object({
          testId: z.string().min(1),
          fixtureHash: z.string().nullable().optional(),
        })
        .optional(),
    }),
  ),
  errors: z.array(z.string()),
  exitCode: z.number(),
});
type SelectionRow = {
  id: string;
  source: 'stable' | typeof ENGINE_ID_SOURCE;
  fixtureHash: string | null;
};
export function parseRerun(data: unknown, errors: boolean, inconclusive: boolean): SelectionRow[] {
  const parsed = reportSchema.parse(data);
  const seen = new Set<string>();
  for (const [index, row] of parsed.cases.entries()) {
    if (seen.has(row.id)) throw Error('Duplicate case ID in rerun report: ' + row.id);
    seen.add(row.id);
    if (hasInconsistentId(row))
      throw Error(`Inconsistent case ID in rerun report: ${row.id} differs from cases.${index}.report.testId`);
  }
  const selected = parsed.cases.filter(
    (c) => c.verdict === 'fail' || (errors && c.verdict === 'error') || (inconclusive && c.verdict === 'inconclusive'),
  );
  if (!selected.length) throw Error('Rerun report has no selected cases.');
  return selected.map((c) => ({
    id: c.id,
    source: c.idSource ?? (c.report?.testId === c.id ? 'stable' : ENGINE_ID_SOURCE),
    fixtureHash: c.report?.fixtureHash ?? null,
  }));
}
/** The stable ID of a Circuit test, or null for a plain runner test. */
export function stableCaseId(test: RunnerCase, root?: string) {
  return test.registration ? stableId(test, test.registration.caseId, root) : null;
}
type SelectedCase = {
  row: SelectionRow;
  test: RunnerCase;
  fixtureHash: string | null;
};

/** Only registered cases can recheck identity and fixture data inside the worker. */
export function rerunSelectionMetadata(
  selected: SelectedCase[],
  root?: string,
): NonNullable<WorkerSettings['selection']> {
  return Object.fromEntries(
    selected.flatMap(({ test, fixtureHash }) => {
      const id = stableCaseId(test, root);
      return id ? [[test.id, { id, fixtureHash }] as const] : [];
    }),
  );
}

export function selectRerun(
  rows: SelectionRow[],
  all: RunnerCase[],
  filtered: RunnerCase[],
  allowFallback: boolean,
  root?: string,
) {
  const diagnostics: string[] = [],
    warnings: string[] = [];
  const selected: SelectedCase[] = [];
  const stableIds = new Map<RunnerCase, string | null>();
  const stableIdOf = (t: RunnerCase) => {
    if (!stableIds.has(t)) stableIds.set(t, stableCaseId(t, root));
    return stableIds.get(t);
  };
  for (const row of rows) {
    if (row.source === ENGINE_ID_SOURCE && !allowFallback)
      diagnostics.push('Fallback ID requires --allow-fallback-ids: ' + row.id);
    else if (row.source === ENGINE_ID_SOURCE) warnings.push('Fallback Vitest ID is less reliable: ' + row.id);
    const match = (t: RunnerCase) => (row.source === 'stable' ? stableIdOf(t) === row.id : t.id === row.id);
    const matches = all.filter(match);
    if (!matches.length) {
      diagnostics.push('Missing case: ' + row.id);
      continue;
    }
    if (matches.length !== 1) {
      diagnostics.push('Ambiguous case: ' + row.id);
      continue;
    }
    const fixtureHash = matches[0]!.registration?.fixtureHash ?? null;
    if (row.fixtureHash && fixtureHash && row.fixtureHash !== fixtureHash)
      diagnostics.push('Fixture changed: ' + row.id);
    else if (!row.fixtureHash || !fixtureHash) warnings.push('Fixture identity unverifiable: ' + row.id);
    const candidates = filtered.filter(match).filter((t) => t.mode !== 'skip' && t.mode !== 'todo');
    if (!candidates.length) {
      warnings.push('Excluded by current filters: ' + row.id);
      continue;
    }
    if (candidates.length !== 1) {
      diagnostics.push('Ambiguous filtered case: ' + row.id);
      continue;
    }
    const test = candidates[0]!;
    if (test.registration?.judgeRecordUnavailable) diagnostics.push('Judge record unavailable: ' + row.id);
    if (selected.some((item) => item.test.id === test.id && item.test.project === test.project))
      diagnostics.push('Multiple report IDs match the same case: ' + row.id);
    selected.push({ row, test, fixtureHash });
  }
  if (!selected.length && !diagnostics.length) diagnostics.push('No rerun cases remain after current filters.');
  return { selected, warnings, diagnostics };
}
