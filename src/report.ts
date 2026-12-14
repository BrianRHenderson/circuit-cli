import { redactRecord } from './redaction.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { TestModule } from 'vitest/node';
import type { TestReport } from './index.js';
import type { Verdict } from './matchers.js';
import { fingerprint, serializeError } from './records.js';
import { type Redaction } from './evidence.js';

type Outcome = Verdict | 'skip';
export interface CaseReport {
  id: string;
  name: string;
  location: string;
  verdict: Outcome;
  message: string;
  report?: TestReport;
}
export interface RunReport {
  version: 1;
  cases: CaseReport[];
  errors: string[];
  exitCode: number;
}
export function exitCode(outcomes: Outcome[], infrastructure = false) {
  return infrastructure || !outcomes.length || outcomes.includes('error')
    ? 2
    : outcomes.includes('fail')
      ? 1
      : outcomes.includes('inconclusive')
        ? 3
        : 0;
}
function verdict(name?: string): Verdict {
  if (name === 'InconclusiveError') return 'inconclusive';
  if (['CircuitFailure', 'AssertionError', 'JestExtendError'].includes(name ?? '')) return 'fail';
  return 'error';
}
export function classifyTestOutcome(
  state: string,
  errorNames: (string | undefined)[],
  reportVerdict?: Verdict,
): Outcome {
  if (state === 'skipped') return 'skip';
  if (state === 'passed') return 'pass';
  const outcomes = errorNames.map(verdict);
  if (outcomes.includes('error')) return 'error';
  if (outcomes.includes('fail')) return 'fail';
  if (outcomes.includes('inconclusive')) return 'inconclusive';
  return reportVerdict ?? 'error';
}
export function collectReport(
  modules: readonly TestModule[],
  unhandled: readonly unknown[],
  options?: Redaction,
): RunReport {
  const errors = unhandled.map((e) => String((e as Error)?.message ?? e)),
    cases: CaseReport[] = [];
  for (const file of modules) {
    for (const suite of [file, ...file.children.allSuites()])
      for (const error of suite.errors()) errors.push(error.message ?? 'Suite failed');
    for (const test of file.children.allTests()) {
      const state = test.result(),
        report = (test.meta() as { circuit?: TestReport }).circuit;
      const status = classifyTestOutcome(
        state.state,
        state.errors?.map((e) => e.name) ?? [],
        report?.verdict,
      );
      const location = file.moduleId + (test.location ? ':' + test.location.line : '');
      const message = state.errors?.map((e) => e.message).join('\n') ?? '';
      cases.push({
        id: report?.testId ?? test.id,
        name: test.fullName,
        location,
        verdict: status,
        message,
        ...(report ? { report } : {}),
      });
    }
  }
  if (!cases.length) errors.push('No tests discovered.');
  return redactRecord(
    {
      version: 1,
      cases,
      errors,
      exitCode: exitCode(
        cases.map((c) => c.verdict),
        !!errors.length,
      ),
    },
    options,
  ) as RunReport;
}
export function terminal(run: RunReport) {
  const lines = run.errors.map((message) => 'ERROR ' + message);
  for (const c of run.cases) {
    const report = c.report;
    lines.push(c.verdict.toUpperCase() + ' ' + c.name + ' (' + c.location + ')');
    if (c.message) lines.push('  ' + c.message);
    if (!report) continue;
    lines.push(
      '  ' +
        report.passed +
        '/' +
        report.planned +
        ' passed (' +
        (100 * report.passRate).toFixed(1) +
        '%), ' +
        report.failed +
        ' failed, ' +
        report.errors +
        ' errors, ' +
        report.inconclusive +
        ' inconclusive, ' +
        report.missing +
        ' missing',
    );
    function interval(
      label: string,
      value: NonNullable<CaseReport['report']>['recordedSuccessInterval'],
    ) {
      return value
        ? '  ' +
            label +
            ' (' +
            value.successes +
            '/' +
            value.total +
            '): 95% Wilson interval [' +
            (100 * value.lower).toFixed(1) +
            '%, ' +
            (100 * value.upper).toFixed(1) +
            '%]'
        : '  ' + label + ': unavailable (no trials in denominator)';
    }
    lines.push(interval('Recorded success', report.recordedSuccessInterval));
    lines.push(
      interval('Conclusive success', report.conclusiveSuccessInterval),
    );
    const m = report.metrics;
    if (m.executions)
      lines.push(
        '  Median ' +
          m.median?.toFixed(1) +
          ' ms, P95 ' +
          m.p95?.toFixed(1) +
          ' ms, model calls ' +
          (m.modelCalls ?? '?') +
          ', tools ' +
          (m.toolCalls ?? '?') +
          ', steps ' +
          (m.steps ?? '?') +
          ', tokens ' +
          (m.tokens ?? '?') +
          ', cost ' +
          (m.cost ?? '?') +
          ', average ' +
          (m.averageCost ?? '?') +
          ', evaluator cost ' +
          (m.evaluator.cost ?? '?'),
      );
    for (const t of report.trials)
      for (const a of t.attempts) {
        if (a.verdict !== 'pass') {
          lines.push('  Trial ' + t.trial + ' ' + a.verdict + ' ' + (a.error ?? ''));
          for (const f of a.findings)
            if (f.verdict !== 'pass')
              lines.push(
                '    ' +
                  f.matcher +
                  ' ' +
                  f.explanation +
                  ' expected ' +
                  JSON.stringify(f.expected) +
                  ' observed ' +
                  JSON.stringify(f.actual),
              );
          for (const r of a.records)
            lines.push(
              '    ' +
                r.events
                  .map((e) => e.sequence + ' ' + e.type + ('name' in e ? ' ' + e.name : ''))
                  .join(' → '),
            );
        }
        for (const artifact of a.artifacts) lines.push('  Evidence ' + artifact);
      }
  }
  return lines.join('\n');
}
function xml(v: string) {
  return v
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
export function junit(run: RunReport) {
  const cases = run.cases.map((c) => {
    const element =
      c.verdict === 'error'
        ? 'error'
        : c.verdict === 'fail'
          ? 'failure'
          : c.verdict === 'pass'
            ? null
            : 'skipped';
    const body = element
      ? '<' + element + ' type="' + c.verdict + '">' + xml(c.message) + '</' + element + '>'
      : '';
    return (
      '<testcase name="' +
      xml(c.name) +
      '" classname="' +
      xml(c.location) +
      '" status="' +
      c.verdict +
      '">' +
      body +
      '<system-out>' +
      xml(JSON.stringify(c.report ?? {})) +
      '</system-out></testcase>'
    );
  });
  cases.push(
    ...run.errors.map((e) => '<testcase name="infrastructure"><error>' + xml(e) + '</error></testcase>'),
  );
  return (
    '<?xml version="1.0" encoding="UTF-8"?><testsuite name="Circuit" tests="' +
    cases.length +
    '" errors="' +
    (run.errors.length + run.cases.filter((c) => c.verdict === 'error').length) +
    '" failures="' +
    run.cases.filter((c) => c.verdict === 'fail').length +
    '" skipped="' +
    run.cases.filter((c) => ['skip', 'inconclusive'].includes(c.verdict)).length +
    '">' +
    cases.join('') +
    '</testsuite>'
  );
}
const row = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  fixture: z.string().nullable(),
  config: z.string().nullable(),
  evaluators: z.array(z.string()),
  sample: z.int().nonnegative(),
  passRate: z.number().min(0).max(1).nullable(),
  median: z.number().nullable(),
  p95: z.number().nullable(),
  cost: z.number().nullable(),
  modelCalls: z.number().nullable(),
  critical: z.int().nonnegative(),
});
const baseline = z.strictObject({ version: z.literal(1), cases: z.array(row) });
export function baselineData(run: RunReport) {
  const rows = run.cases
    .filter((c) => c.verdict !== 'skip')
    .map((c) => {
      const r = c.report,
        m = r?.metrics;
      return {
        id: c.id,
        name: c.name,
        fixture: r?.fixtureHash ?? null,
        config: r?.configHash ?? null,
        evaluators: [
          ...new Set(
            r?.trials.flatMap((t) =>
              t.findings.flatMap((f) =>
                f.evaluation ? [fingerprint([f.evaluation.evaluator, f.expected])] : [],
              ),
            ) ?? [],
          ),
        ].sort(),
        sample: r?.planned ?? 1,
        passRate: r?.passRate ?? (c.verdict === 'pass' ? 1 : 0),
        median: m?.median ?? null,
        p95: m?.p95 ?? null,
        cost: m?.cost ?? null,
        modelCalls: m?.modelCalls ?? null,
        critical: r?.criticalViolations ?? 0,
      };
    });
  if (new Set(rows.map((r) => r.id)).size !== rows.length)
    throw Error('Duplicate case ID. Supply distinct caseId values.');
  return baseline.parse({ version: 1, cases: rows });
}
function baselinePath(directory: string, name: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw Error('Invalid baseline name.');
  return join(directory, 'baselines', name + '.json');
}
export async function saveBaseline(dir: string, name: string, run: RunReport) {
  const path = baselinePath(dir, name);
  await mkdir(join(dir, 'baselines'), { recursive: true });
  await writeFile(path, JSON.stringify(baselineData(run), null, 2), {
    flag: 'wx',
  });
  return path;
}
export async function compareBaseline(dir: string, name: string, run: RunReport) {
  const prior = baseline.parse(JSON.parse(await readFile(baselinePath(dir, name), 'utf8'))),
    current = baselineData(run);
  const beforeById = new Map(prior.cases.map((row) => [row.id, row]));
  if (beforeById.size !== prior.cases.length) throw Error('Duplicate case ID in baseline.');
  const afterById = new Map(current.cases.map((row) => [row.id, row]));
  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
  return [...ids].map((id) => {
    const before = beforeById.get(id),
      after = afterById.get(id);
    return {
      id,
      state: !before
        ? 'added'
        : !after
          ? 'missing'
          : before.fixture !== after.fixture
            ? 'fixture changed'
            : 'matched',
      configChanged: before?.config !== after?.config,
      evaluatorChanged: JSON.stringify(before?.evaluators) !== JSON.stringify(after?.evaluators),
      before,
      after,
    };
  });
}
