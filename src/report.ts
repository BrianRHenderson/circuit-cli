import { redactRecord } from './redaction.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { TestReport } from './index.js';
import type { Verdict } from './matchers.js';
import { verdictForName } from './internal.js';
import { circuitInclude, type BaselineChecks } from './config.js';
import type { Attempt } from './trials.js';
import { fingerprint, type Execution } from './records.js';
import { type Redaction } from './evidence.js';
import { ENGINE_ID_SOURCE, type RunnerResult } from './runner/types.js';
import { type StateIgnore } from './state-compare.js';
import { compareStates, countStates, normalizeStateIgnore, stateIgnoreDiffers } from './baseline-state.js';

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
        message: test.errors.map((e) => (report?.configurationErrors ?? []).reduce(
          (message, diagnostic) => message.replaceAll(diagnostic.message, 'Adapter configuration error (see configurationErrors).'),
          e.message,
        )).join('\n'),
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
/** Version 3 adds `states`: fingerprints of the state each execution left, without ignored paths. */
const rowV3 = rowV2.extend({ states: z.array(z.string()) });
/** A state fingerprint: a sha256 hex digest from `fingerprint()`. Rejects `__proto__` and other non-fingerprint keys. */
const stateKey = z.string().regex(/^[0-9a-f]{64}$/);
/** Checks the raw keys first: zod's `record` silently drops an own `__proto__` key instead of rejecting it. */
const stateCountsSchema = z
  .custom<Record<string, unknown>>(
    (value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value) &&
      Object.keys(value).every((key) => stateKey.safeParse(key).success),
    'stateCounts keys must be state fingerprints',
  )
  .pipe(z.record(stateKey, z.int().positive()));
/**
 * Version 4 counts how many executions left each state, so `stateChanged` can compare how often
 * each state appears, and stores `state.ignore` (sorted, deduplicated) so editing it is reported, not flagged.
 */
const rowV4 = rowV2.extend({ stateCounts: stateCountsSchema });
const baselineV4 = z.strictObject({
  version: z.literal(4),
  stateIgnore: z.array(z.string()),
  cases: z.array(rowV4),
});
const baseline = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), cases: z.array(row) }),
  z.strictObject({ version: z.literal(2), cases: z.array(rowV2) }),
  z.strictObject({ version: z.literal(3), cases: z.array(rowV3) }),
  baselineV4,
]);
type BaselineRow = z.infer<typeof row> &
  Partial<Pick<z.infer<typeof rowV3>, 'completed' | 'coverage' | 'agents' | 'states'>> &
  Partial<Pick<z.infer<typeof rowV4>, 'stateCounts'>>;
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
  /**
   * How often each state appears changed: total variation distance >= 0.5 when both sides have at
   * least `minSamples` executions with state; otherwise only when they share no state. A version 3
   * baseline uses the set of distinct states. False when either side has no state. When
   * `stateIgnoreChanged` is true, the current run is counted with the baseline's `state.ignore`.
   */
  stateChanged: boolean;
  /** The case is in both runs and the baseline was saved with a different `state.ignore`. */
  stateIgnoreChanged: boolean;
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
      // Appeals are sampled, so keep the first evaluator's identity. The judge hash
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

export function baselineData(run: RunReport, ignoreState?: StateIgnore) {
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
        stateCounts: countStates(records, ignoreState),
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
  return baselineV4.parse({ version: 4, stateIgnore: normalizeStateIgnore(ignoreState), cases: rows });
}
function baselinePath(directory: string, name: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw Error('Invalid baseline name.');
  return join(directory, 'baselines', name + '.json');
}
export async function saveBaseline(dir: string, name: string, run: RunReport, ignoreState?: StateIgnore) {
  const path = baselinePath(dir, name);
  await mkdir(join(dir, 'baselines'), { recursive: true });
  await writeFile(path, JSON.stringify(baselineData(run, ignoreState), null, 2), {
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
  ignoreState?: StateIgnore,
): Promise<Comparison[]> {
  const prior = baseline.parse(JSON.parse(await readFile(baselinePath(dir, name), 'utf8'))),
    current = baselineData(run, ignoreState);
  const beforeById = new Map<string, BaselineRow>(prior.cases.map((row) => [row.id, row]));
  if (beforeById.size !== prior.cases.length) throw Error('Duplicate case ID in baseline.');
  const afterById = new Map<string, BaselineRow>(current.cases.map((row) => [row.id, row]));
  // After a state.ignore edit, count the current run's state again with the baseline's list, so
  // both sides ignore the same paths and a real change in the same run still warns.
  const priorIgnore = prior.version === 4 ? prior.stateIgnore : undefined;
  const stateById = stateIgnoreDiffers(priorIgnore, current.stateIgnore)
    ? new Map(run.cases.map((c) => [c.id, { stateCounts: countStates(caseAttempts(c).flatMap((a) => a.records), priorIgnore) }]))
    : afterById;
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
    // Unlike the other rules, `minSamples` here counts executions with state (retries included), not completed trials.
    const { stateChanged, stateIgnoreChanged } = compareStates(before, after && stateById.get(id), {
      minSamples: checks?.minSamples,
      ignore: { before: priorIgnore, after: current.stateIgnore },
    });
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
      stateChanged,
      stateIgnoreChanged,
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
