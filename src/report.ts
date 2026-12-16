import { redactRecord } from './redaction.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { TestModule } from 'vitest/node';
import type { TestReport } from './index.js';
import type { Finding, Verdict } from './matchers.js';
import type { summarizeAppeals } from './trials.js';
import { verdictForName } from './internal.js';
import type { BaselineChecks } from './config.js';
import { fingerprint, serializeError } from './records.js';
import { type Redaction } from './evidence.js';

type Outcome = Verdict | 'skip';
export interface CaseReport {
  id: string;
  name: string;
  idSource?: 'stable' | 'vitest';
  location: string;
  verdict: Outcome;
  message: string;
  report?: TestReport;
}
export interface RunReport {
  version: 1;
  runBudget?: ReturnType<import('./run-budget.js').RunBudgetLedger['snapshot']>;
  cases: CaseReport[];
  errors: string[];
  exitCode: number;
  comparison?: Comparison[];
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
export function classifyTestOutcome(
  state: string,
  errorNames: (string | undefined)[],
  reportVerdict?: Verdict,
): Outcome {
  if (state === 'skipped') return 'skip';
  if (state === 'passed') return 'pass';
  const outcomes = errorNames.map(verdictForName);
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
        idSource: report ? 'stable' : 'vitest',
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
function appealLine(a: ReturnType<typeof summarizeAppeals>) {
  const appealed = a.upheld + a.overturned;
  if (!appealed && !a.skipped) return undefined;
  return [`appeals ${appealed} (upheld ${a.upheld}, overturned ${a.overturned}, skipped ${a.skipped})`];
}
function overturned(f: Finding) {
  const appeal = f.evaluation?.appeal;
  return appeal?.status === 'overturned' ? ` (overturned on appeal, was ${appeal.original.verdict})` : '';
}
export function terminal(run: RunReport) {
  const lines = run.errors.map((message) => 'ERROR ' + message);
  if (run.runBudget) lines.push('Run budget ' + JSON.stringify(run.runBudget));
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
    for (const o of report.cliOverrides ?? [])
      lines.push(
        '  CLI ' + o.setting + ' ' + JSON.stringify(o.cli) + ' replaced the test\'s ' + JSON.stringify(o.test),
      );
    const m = report.metrics;
    if (m.executions) {
      // Leave out a metric the adapter declares it can't observe; keep '?' for metrics that should
      // have been observable but weren't.
      const records = report.trials.flatMap((t) => t.attempts.flatMap((a) => a.records));
      const unobservable = (key: 'tools' | 'models' | 'usage') =>
        records.length > 0 && records.every((r) => r.coverage?.[key] === 'unavailable');
      const parts = [
        'Median ' + m.median?.toFixed(1) + ' ms',
        'P95 ' + m.p95?.toFixed(1) + ' ms',
        ...(unobservable('models') ? [] : ['model calls ' + (m.modelCalls ?? '?')]),
        ...(unobservable('tools') ? [] : ['tools ' + (m.toolCalls ?? '?')]),
        ...(unobservable('models') ? [] : ['steps ' + (m.steps ?? '?')]),
        ...(unobservable('usage')
          ? []
          : [
              'tokens ' + (m.tokens ?? '?'),
              'cost ' + (m.cost ?? '?'),
              'average ' + (m.averageCost ?? '?'),
            ]),
        ...(m.evaluator.calls ? ['evaluator cost ' + (m.evaluator.cost ?? '?')] : []),
        ...(appealLine(m.evaluator.appeals) ?? []),
      ];
      lines.push('  ' + parts.join(', '));
    }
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
                  overturned(f) +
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
  if (run.comparison && !run.comparison.some((c) => c.rules)) {
    lines.push('Baseline observations\n' + JSON.stringify(run.comparison, null, 2));
  } else if (run.comparison) {
    lines.push('Baseline comparison');
    for (const c of run.comparison) {
      lines.push('  ' + c.id + ': ' + c.state);
      if (c.configChanged || c.agentChanged) lines.push('    WARNING agent or configuration changed');
      for (const rule of c.rules ?? [])
        lines.push(
          '    ' +
            rule.status.toUpperCase() +
            ' ' +
            rule.rule +
            ': baseline ' +
            (rule.baseline ?? '?') +
            ', observed ' +
            (rule.observed ?? '?') +
            ', threshold ' +
            rule.threshold +
            ' ' +
            rule.units +
            (rule.reason ? ' (' + rule.reason + ')' : ''),
        );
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
  const decisions = (run.comparison ?? []).flatMap((comparison) =>
    (comparison.rules ?? []).map((rule) => ({ id: comparison.id, rule })),
  );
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
    ...decisions.map(({ id, rule }) => {
      const details = xml(JSON.stringify(rule));
      const body = rule.status === 'fail'
        ? '<failure type="baseline">' + details + '</failure>'
        : rule.status === 'inconclusive'
          ? '<skipped type="inconclusive">' + details + '</skipped>'
          : '';
      return '<testcase name="' + xml(id + ' - ' + rule.rule) +
        '" classname="Baseline comparison" status="' + rule.status + '">' +
        body + '<system-out>' + details + '</system-out></testcase>';
    }),
  );
  cases.push(
    ...run.errors.map((e) => '<testcase name="infrastructure"><error>' + xml(e) + '</error></testcase>'),
  );
  return (
    '<?xml version="1.0" encoding="UTF-8"?><testsuite name="Circuit" tests="' +
    cases.length +
    '" errors="' +
    (run.errors.length + run.cases.filter((c) => c.verdict === 'error').length) +
    '" failures="' +
    (run.cases.filter((c) => c.verdict === 'fail').length +
      decisions.filter(({ rule }) => rule.status === 'fail').length) +
    '" skipped="' +
    (run.cases.filter((c) => ['skip', 'inconclusive'].includes(c.verdict)).length +
      decisions.filter(({ rule }) => rule.status === 'inconclusive').length) +
    '">' +
    cases.join('') +
    (run.runBudget ? '<system-out>' + xml(JSON.stringify(run.runBudget)) + '</system-out>' : '') +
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
const metric = z.enum(['passRate', 'median', 'p95', 'cost', 'modelCalls', 'critical']);
type Metric = z.infer<typeof metric>;
const rowV2 = row.extend({
  completed: z.int().nonnegative(),
  coverage: z.record(metric, z.boolean()),
  agents: z.array(z.string()),
});
const baselineV2 = z.strictObject({
  version: z.literal(2),
  cases: z.array(rowV2),
});
const baseline = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), cases: z.array(row) }),
  baselineV2,
]);
type BaselineRow = z.infer<typeof row> &
  Partial<Pick<z.infer<typeof rowV2>, 'completed' | 'coverage' | 'agents'>>;
export interface RuleDecision {
  rule: string;
  baseline: number | null;
  observed: number | null;
  threshold: number;
  units: string;
  status: 'pass' | 'fail' | 'inconclusive';
  reason?: string;
}
export interface Comparison {
  id: string;
  state: string;
  configChanged: boolean;
  agentChanged: boolean;
  evaluatorChanged: boolean;
  before?: BaselineRow;
  after?: BaselineRow;
  rules?: RuleDecision[];
}
export function baselineData(run: RunReport) {
  const rows = run.cases
    .filter((c) => c.verdict !== 'skip')
    .map((c) => {
      const r = c.report,
        m = r?.metrics;
      const attempts = r?.trials.flatMap((t) => t.attempts) ?? [];
      const records = attempts.flatMap((a) => a.records);
      const outcomesComplete =
        !!r &&
        r.trials.length === r.planned &&
        r.trials.every((t) => t.verdict === 'pass' || t.verdict === 'fail');
      const executionsComplete =
        outcomesComplete && attempts.length > 0 && attempts.every((a) => a.records.length > 0);
      return {
        id: c.id,
        name: c.name,
        fixture: r?.fixtureHash ?? null,
        config: r?.configHash ?? null,
        evaluators: [
          ...new Set(
            attempts.flatMap((a) =>
              a.findings.flatMap((f) =>
                f.evaluation
                  ? [
                      // A judge's hash covers its instructions too, so editing them shows as a new evaluator.
                      // Appeals are sampled, so an appealed finding counts under its first judge.
                      fingerprint([
                        f.evaluation.appeal && 'original' in f.evaluation.appeal
                          ? f.evaluation.appeal.original.evaluator
                          : f.evaluation.evaluator,
                        f.expected,
                        ...(f.evaluation.judge ? [f.evaluation.judge.hash] : []),
                      ]),
                    ]
                  : [],
              ),
            ),
          ),
        ].sort(),
        agents: [
          ...new Set(
            records.map((record) =>
              fingerprint({
                adapter: record.provenance.adapter,
                agentHash: record.provenance.agentHash,
                promptHash: record.provenance.promptHash,
                requestedModel: record.provenance.requestedModel,
                modelVersion: record.provenance.modelVersion,
                sampling: record.provenance.sampling,
                tools: record.provenance.tools,
                toolDefinitions: record.provenance.toolDefinitions,
                seed: record.provenance.seed,
              }),
            ),
          ),
        ].sort(),
        sample: r?.planned ?? 1,
        completed: r?.trials.length ?? 0,
        passRate: r?.passRate ?? (c.verdict === 'pass' ? 1 : 0),
        median: m?.median ?? null,
        p95: m?.p95 ?? null,
        cost: m?.cost ?? null,
        modelCalls: m?.modelCalls ?? null,
        critical: r?.criticalViolations ?? 0,
        coverage: {
          passRate: outcomesComplete,
          critical: outcomesComplete,
          median: executionsComplete && m?.median != null,
          p95: executionsComplete && m?.p95 != null,
          cost: executionsComplete && m?.cost != null,
          modelCalls: executionsComplete && m?.modelCalls != null,
        },
      };
    });
  if (new Set(rows.map((r) => r.id)).size !== rows.length)
    throw Error('Duplicate case ID. Supply distinct caseId values.');
  return baselineV2.parse({ version: 2, cases: rows });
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
const rules: {
  rule: keyof BaselineChecks;
  metric: Metric;
  units: string;
  direction: 'drop' | 'increase';
  total?: boolean;
  evaluator?: boolean;
}[] = [
  {
    rule: 'maxPassRateDrop',
    metric: 'passRate',
    units: 'fraction',
    direction: 'drop',
    evaluator: true,
  },
  {
    rule: 'maxMedianIncreaseMs',
    metric: 'median',
    units: 'ms',
    direction: 'increase',
  },
  {
    rule: 'maxP95IncreaseMs',
    metric: 'p95',
    units: 'ms',
    direction: 'increase',
  },
  {
    rule: 'maxCostIncrease',
    metric: 'cost',
    units: 'execution cost (including retries; excluding evaluator)',
    direction: 'increase',
    total: true,
  },
  {
    rule: 'maxModelCallsIncrease',
    metric: 'modelCalls',
    units: 'calls',
    direction: 'increase',
    total: true,
  },
  {
    rule: 'maxCriticalIncrease',
    metric: 'critical',
    units: 'violations',
    direction: 'increase',
    total: true,
    evaluator: true,
  },
];
export async function compareBaseline(
  dir: string,
  name: string,
  run: RunReport,
  checks?: BaselineChecks,
): Promise<Comparison[]> {
  const prior = baseline.parse(JSON.parse(await readFile(baselinePath(dir, name), 'utf8'))),
    current = baselineData(run);
  const beforeById = new Map<string, BaselineRow>(prior.cases.map((row) => [row.id, row]));
  if (beforeById.size !== prior.cases.length) throw Error('Duplicate case ID in baseline.');
  const afterById = new Map<string, BaselineRow>(current.cases.map((row) => [row.id, row]));
  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
  return [...ids].map((id) => {
    const before = beforeById.get(id),
      after = afterById.get(id);
    const state = !before
      ? 'added'
      : !after
        ? 'missing'
        : before.fixture !== after.fixture
          ? 'fixture changed'
          : 'matched';
    const configChanged = !!before && !!after && before.config !== after.config;
    const agentChanged =
      !!before?.agents && !!after?.agents && !isDeepStrictEqual(before.agents, after.agents);
    const evaluatorChanged =
      !!before && !!after && !isDeepStrictEqual(before.evaluators, after.evaluators);
    const decisions =
      checks &&
      rules.flatMap((spec): RuleDecision[] => {
        const threshold = checks[spec.rule];
        if (threshold === undefined) return [];
        const baselineValue = before?.[spec.metric] ?? null,
          observed = after?.[spec.metric] ?? null;
        let reason: string | undefined;
        if (!before) reason = 'added';
        else if (!after) reason = 'missing';
        else if (!before.fixture || !after.fixture) reason = 'fixture_unavailable';
        else if (before.fixture !== after.fixture) reason = 'fixture_changed';
        else if (before.completed === undefined || after.completed === undefined)
          reason = 'coverage_unavailable';
        else if (before.completed < checks.minSamples || after.completed < checks.minSamples)
          reason = 'insufficient_samples';
        else if (before.completed !== before.sample || after.completed !== after.sample)
          reason = 'incomplete_samples';
        else if (spec.total && before.sample !== after.sample) reason = 'exposure_changed';
        else if (spec.evaluator && evaluatorChanged) reason = 'evaluator_changed';
        else if (
          !before.coverage?.[spec.metric] ||
          !after.coverage?.[spec.metric] ||
          baselineValue === null ||
          observed === null
        )
          reason = 'metric_unavailable';
        const difference =
          baselineValue === null || observed === null
            ? 0
            : spec.direction === 'drop'
              ? baselineValue - observed
              : observed - baselineValue;
        // Allow for floating-point rounding at an exactly configured decimal boundary.
        const rounding = threshold === 0 ? 0 : Number.EPSILON * 4 *
          Math.max(Math.abs(baselineValue ?? 0), Math.abs(observed ?? 0), threshold);
        return [
          {
            rule: spec.rule,
            baseline: baselineValue,
            observed,
            threshold,
            units: spec.units,
            status: reason ? 'inconclusive' : difference - threshold > rounding ? 'fail' : 'pass',
            ...(reason ? { reason } : {}),
          },
        ];
      });
    return {
      id,
      state,
      configChanged,
      agentChanged,
      evaluatorChanged,
      before,
      after,
      ...(decisions ? { rules: decisions } : {}),
    };
  });
}
export function applyBaselineChecks(run: RunReport, comparison: Comparison[]): void {
  run.comparison = comparison;
  const outcomes: Outcome[] = comparison.flatMap((c) => (c.rules ?? []).map((r) => r.status));
  run.exitCode = exitCode(
    [...run.cases.map((c) => c.verdict), ...outcomes],
    run.exitCode === 2 || !!run.errors.length,
  );
}
