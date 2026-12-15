import { z } from "zod";
import type { TestCase } from "vitest/node";
import { stableCaseId, type Registration } from "./identity.js";

// Parse only selection fields. The report is never used as configuration.
const reportSchema = z.object({
  version: z.literal(1),
  cases: z.array(
    z.object({
      id: z.string().min(1),
      idSource: z.enum(["stable", "vitest"]).optional(),
      verdict: z.enum(["pass", "fail", "error", "inconclusive", "skip"]),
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
  source: "stable" | "vitest";
  fixtureHash: string | null;
};
export function parseRerun(
  data: unknown,
  errors: boolean,
  inconclusive: boolean,
): SelectionRow[] {
  const parsed = reportSchema.parse(data);
  const seen = new Set<string>();
  for (const row of parsed.cases) {
    if (seen.has(row.id))
      throw Error("Duplicate case ID in rerun report: " + row.id);
    seen.add(row.id);
    if (row.idSource === "stable" && row.report && row.report.testId !== row.id)
      throw Error("Inconsistent case ID in rerun report: " + row.id);
  }
  const selected = parsed.cases.filter(
    (c) =>
      c.verdict === "fail" ||
      (errors && c.verdict === "error") ||
      (inconclusive && c.verdict === "inconclusive"),
  );
  if (!selected.length) throw Error("Rerun report has no selected cases.");
  return selected.map((c) => ({
    id: c.id,
    source: c.idSource ?? (c.report?.testId === c.id ? "stable" : "vitest"),
    fixtureHash: c.report?.fixtureHash ?? null,
  }));
}
export function selectRerun(
  rows: SelectionRow[],
  all: TestCase[],
  filtered: TestCase[],
  allowFallback: boolean,
) {
  const diagnostics: string[] = [],
    warnings: string[] = [];
  const selected: {
    row: SelectionRow;
    test: TestCase;
    fixtureHash: string | null;
  }[] = [];
  const stableIds = new Map<TestCase, string | null>();
  const stableIdOf = (t: TestCase) => {
    if (!stableIds.has(t)) {
      const registration = (t.meta() as { circuitRegistration?: Registration })
        .circuitRegistration;
      stableIds.set(t, registration ? stableCaseId(t, registration) : null);
    }
    return stableIds.get(t);
  };
  for (const row of rows) {
    if (row.source === "vitest" && !allowFallback)
      diagnostics.push("Fallback ID requires --allow-fallback-ids: " + row.id);
    else if (row.source === "vitest")
      warnings.push("Fallback Vitest ID is less reliable: " + row.id);
    const match = (t: TestCase) =>
      row.source === "stable" ? stableIdOf(t) === row.id : t.id === row.id;
    const matches = all.filter(match);
    if (!matches.length) {
      diagnostics.push("Missing case: " + row.id);
      continue;
    }
    if (matches.length !== 1) {
      diagnostics.push("Ambiguous case: " + row.id);
      continue;
    }
    const registration = (
      matches[0]!.meta() as { circuitRegistration?: Registration }
    ).circuitRegistration;
    const fixtureHash = registration?.fixtureHash ?? null;
    if (row.fixtureHash && fixtureHash && row.fixtureHash !== fixtureHash)
      diagnostics.push("Fixture changed: " + row.id);
    else if (!row.fixtureHash || !fixtureHash)
      warnings.push("Fixture identity unverifiable: " + row.id);
    const candidates = filtered
      .filter(match)
      .filter((t) => t.options.mode !== "skip" && t.options.mode !== "todo");
    if (!candidates.length) {
      warnings.push("Excluded by current filters: " + row.id);
      continue;
    }
    if (candidates.length !== 1) {
      diagnostics.push("Ambiguous filtered case: " + row.id);
      continue;
    }
    const test = candidates[0]!;
    if (
      selected.some(
        (item) =>
          item.test.id === test.id && item.test.project === test.project,
      )
    )
      diagnostics.push("Multiple report IDs match the same case: " + row.id);
    selected.push({ row, test, fixtureHash });
  }
  if (!selected.length && !diagnostics.length)
    diagnostics.push("No rerun cases remain after current filters.");
  return { selected, warnings, diagnostics };
}
