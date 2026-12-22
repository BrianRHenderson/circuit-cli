import { redactRecord } from './redaction.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { TestReport } from './index.js';
import type { Verdict } from './matchers.js';
import { verdictForName } from './internal.js';
import type { BaselineChecks } from './config.js';
import { circuitInclude } from './test-files.js';
import type { Attempt } from './trials.js';
import { fingerprint, type Execution } from './records.js';
import type { Redaction } from './redaction.js';
import { ENGINE_ID_SOURCE, type RunnerResult } from './runner/types.js';

type Outcome = Verdict | 'skip';
export interface CaseReport {
  id: string;
  name: string;
  /** `ENGINE_ID_SOURCE` marks a runner-native fallback ID. */
  idSource?: 'stable' | typeof ENGINE_ID_SOURCE;
  location: string;
  verdict: Outcome;
  message: string;
  report?: TestReport;
}
export interface RunReport {
  version: 1;
  runBudget?: ReturnType<import('./run-budget.js').RunBudgetCounter['snapshot']>;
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
export function collectReport(run: RunnerResult, options?: Redaction): RunReport {
  const errors = [...run.errors],
    cases: CaseReport[] = run.cases.map((test) => {
      const report = test.report;
      return {
        id: report?.testId ?? test.id,
        idSource: report ? 'stable' : ENGINE_ID_SOURCE,
        name: test.fullName,
        location: test.file + (test.line ? ':' + test.line : ''),
        verdict: classifyTestOutcome(test.state, test.errors.map((e) => e.name), report?.verdict),
        message: test.errors.map((e) => e.message).join('\n'),
        ...(report ? { report } : {}),
      };
    });
  if (!cases.length)
    errors.push(
      "No tests discovered. Circuit runs the files that include in circuit.config.ts matches, such as the starter config's " +
        circuitInclude +
        '.',
    );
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
export { terminal, type TerminalOptions } from './report-terminal.js';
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
    const diagnostics = c.report?.configurationErrors ?? [];
    const message = [...diagnostics.map(d => d.message), c.message].filter(Boolean).join('\n');
    const body = element
      ? '<' + element + ' type="' + c.verdict + '">' + xml(message) + '</' + element + '>'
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
const metric = z.enum(['passRate', 'median', 'p95', 'cost', 'modelCalls', 'critical']);
type Metric = z.infer<typeof metric>;
const row = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  fixture: z.string().nullable(),
  config: z.string().nullable(),
  evaluators: z.array(z.string()),
  agents: z.array(z.string()),
  sample: z.int().nonnegative(),
  completed: z.int().nonnegative(),
  passRate: z.number().min(0).max(1).nullable(),
  median: z.number().nullable(),
  p95: z.number().nullable(),
  cost: z.number().nullable(),
  modelCalls: z.number().nullable(),
  critical: z.int().nonnegative(),
  coverage: z.record(metric, z.boolean()),
});
type BaselineRow = z.infer<typeof row>;
/** The one format this version reads and writes. A change to it needs a new number. */
const BASELINE_VERSION = 5;
const baselineSchema = z.strictObject({ version: z.literal(BASELINE_VERSION), cases: z.array(row) });
export type Baseline = z.infer<typeof baselineSchema>;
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

function evaluatorFingerprints(attempts: Attempt[]) {
  const hashes = new Set<string>();
  for (const attempt of attempts) {
    for (const finding of attempt.findings) {
      const evaluation = finding.evaluation;
      if (!evaluation) continue;
      // Only some trials are appealed, so keep the first evaluator's identity. The judge hash
      // already covers both its instructions and the appeals judge.
      const { appeal, judge } = evaluation;
      const evaluator = appeal && 'original' in appeal ? appeal.original.evaluator : evaluation.evaluator;
      hashes.add(fingerprint([evaluator, finding.expected, ...(judge ? [judge.hash] : [])]));
    }
  }
  return [...hashes].sort();
}

function agentFingerprints(records: Execution[]) {
  const hashes = new Set<string>();
  for (const { provenance } of records) {
    hashes.add(fingerprint({
      adapter: provenance.adapter,
      agentHash: provenance.agentHash,
      promptHash: provenance.promptHash,
      requestedModel: provenance.requestedModel,
      modelVersion: provenance.modelVersion,
      sampling: provenance.sampling,
      tools: provenance.tools,
      toolDefinitions: provenance.toolDefinitions,
      seed: provenance.seed,
    }));
  }
  return [...hashes].sort();
}

const caseAttempts = (c: RunReport['cases'][number]) => c.report?.trials.flatMap((t) => t.attempts) ?? [];

export function baselineData(run: RunReport): Baseline {
  const rows = run.cases
    .filter((c) => c.verdict !== 'skip')
    .map((c) => {
      const r = c.report,
        m = r?.metrics;
      const attempts = caseAttempts(c);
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
        evaluators: evaluatorFingerprints(attempts),
        agents: agentFingerprints(records),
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
  return baselineSchema.parse({ version: BASELINE_VERSION, cases: rows });
}
/** Checks a baseline's stored JSON. */
export function parseBaseline(value: unknown): Baseline {
  const version = (value as { version?: unknown } | null)?.version;
  if (typeof version === 'number' && version !== BASELINE_VERSION)
    throw Error(
      `it has format ${version}, and this version of Circuit reads format ${BASELINE_VERSION}. ` +
        (version > BASELINE_VERSION ? 'Upgrade Circuit.' : 'Save it again with --save-baseline and --update-baseline.'),
    );
  const saved = baselineSchema.parse(value);
  if (new Set(saved.cases.map((row) => row.id)).size !== saved.cases.length)
    throw Error('Duplicate case ID in baseline.');
  return saved;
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
/** Compares a run with a saved baseline, case by case. */
export function compareBaseline(
  prior: Baseline,
  run: RunReport,
  checks?: BaselineChecks,
): Comparison[] {
  const current = baselineData(run);
  const beforeById = new Map(prior.cases.map((row) => [row.id, row]));
  const afterById = new Map(current.cases.map((row) => [row.id, row]));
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
      !!before && !!after && !isDeepStrictEqual(before.agents, after.agents);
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
        else if (before.completed < checks.minSamples || after.completed < checks.minSamples)
          reason = 'insufficient_samples';
        else if (before.completed !== before.sample || after.completed !== after.sample)
          reason = 'incomplete_samples';
        else if (spec.total && before.sample !== after.sample) reason = 'exposure_changed';
        else if (spec.evaluator && evaluatorChanged) reason = 'evaluator_changed';
        else if (
          !before.coverage[spec.metric] ||
          !after.coverage[spec.metric] ||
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
