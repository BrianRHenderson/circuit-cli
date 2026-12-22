import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { fingerprint } from '../records.js';

const attemptSchema = z.object({
  artifacts: z.array(z.string()),
  findings: z.array(z.object({ expected: z.unknown().optional(), evaluation: z.object({
    evaluator: z.unknown(), judge: z.object({ hash: z.string() }).optional(),
    // Kept so an appeal can be traced back to the first evaluator (see judgeIdentity).
    appeal: z.object({ original: z.object({ evaluator: z.unknown() }).optional() }).optional(),
  }).optional() })),
  records: z.array(z.object({ input: z.unknown().optional(), metrics: z.object({ durationMs: z.number().nonnegative() }), provenance: z.object({ redacted: z.boolean(), agentHash: z.string().nullable(), requestedModel: z.string().nullable(), modelVersion: z.string().nullable(), adapter: z.string() }) })),
});
const trialSchema = z.object({ trial: z.number(), verdict: z.string(), configurationError: z.boolean().optional(), attempts: z.array(attemptSchema) });
const countsSchema = z.object({
  planned: z.number().int().positive(),
  passed: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  fixtureHash: z.string().nullable().optional(),
  configHash: z.string().optional(),
  trials: z.array(trialSchema),
  metrics: z.object({ median: z.number().nullable() }),
}).refine(r => r.passed + r.errors <= r.planned, 'Passed and error counts together cannot exceed planned trials.');
const caseSchema = z.object({
  id: z.string().min(1), name: z.string(), verdict: z.string(), idSource: z.string().optional(),
  report: countsSchema.optional(),
});
const reportSchema = z.object({ version: z.literal(1), cases: z.array(caseSchema), errors: z.array(z.string()), exitCode: z.number() });
export type ComparisonReport = z.infer<typeof reportSchema>;
type CaseReport = z.infer<typeof caseSchema>;

async function read(path: string): Promise<ComparisonReport> {
  const source = await readFile(path, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    throw Error(`${path}: malformed JSON. Supply a saved Circuit JSON test report.`);
  }
  return parseComparisonReport(raw, path);
}
/** Validates a parsed JSON test report. Exported for tests. */
export function parseComparisonReport(raw: unknown, path = 'report'): ComparisonReport {
  if (!raw || typeof raw !== 'object' || !('version' in raw) || raw.version !== 1)
    throw Error(`${path}: incompatible report version; expected a Circuit JSON test report with version 1.`);
  const parsed = reportSchema.safeParse(raw);
  if (!parsed.success) throw Error(`${path}: invalid Circuit JSON test report: ${parsed.error.message}`);
  return parsed.data;
}
type Status = 'match' | 'changed' | 'unknown';
function status(a: unknown, b: unknown): Status {
  return a == null || b == null ? 'unknown' : isDeepStrictEqual(a, b) ? 'match' : 'changed';
}
/** null is a known absence. Only omitted metadata is unknown. */
function presence(a: unknown, b: unknown): Status {
  if (a === undefined || b === undefined) return 'unknown';
  return isDeepStrictEqual(a, b) ? 'match' : 'changed';
}
type Finding = CaseReport extends { report?: { trials: { attempts: { findings: (infer F)[] }[] }[] } } ? F : never;
/**
 * Only inconclusive verdicts are appealed, so a finding's evaluator may be the appeals judge in one run and the
 * first judge in the other. Use the first evaluator, as baselines do (report.ts evaluatorFingerprints);
 * the judge hash already covers the appeals judge's configuration.
 */
function judgeIdentity({ evaluation }: Finding) {
  if (!evaluation) return null;
  const evaluator = evaluation.appeal?.original ? evaluation.appeal.original.evaluator : evaluation.evaluator;
  return fingerprint([evaluator ?? null, evaluation.judge?.hash ?? null]);
}
function data(c: CaseReport) {
  const r = c.report;
  const trials = r?.trials ?? [];
  const attempts = trials.flatMap(t => t.attempts);
  const records = attempts.flatMap(a => a.records);
  const inputs = records.length && records.every(x => x.input !== undefined && !x.provenance.redacted)
    ? [...new Set(records.map(x => fingerprint(x.input)))].sort() : null;
  const findings = attempts.flatMap(a => a.findings);
  const judges = findings.map(judgeIdentity).filter((x): x is string => !!x).sort();
  const rubrics = findings.filter(f => f.evaluation && f.expected != null).map(f => fingerprint(f.expected)).sort();
  const agents = [...new Set(records.map(x => x.provenance.adapter).filter((x): x is string => !!x))].sort();
  const models = [...new Set(records.map(x => x.provenance.requestedModel ?? x.provenance.modelVersion).filter((x): x is string => !!x))].sort();
  return {
    blocked: trials.some(t => t.configurationError),
    passed: r?.passed ?? null, denominator: r?.planned ?? null, errors: r?.errors ?? (c.verdict === 'error' ? 1 : 0),
    medianMs: r?.metrics?.median ?? null, agent: agents.length ? agents : null, model: models.length ? models : null,
    evidence: trials.map(t => ({ trial: t.trial, verdict: t.verdict, artifacts: t.attempts.flatMap(a => a.artifacts) })),
    durations: records.map(x => x.metrics.durationMs), inputs, config: r?.configHash ?? null,
    // null means known to be absent (no fixture, or attempts with no judged findings); undefined means not recorded.
    fixture: r ? r.fixtureHash : undefined,
    judges: judges.length ? [...new Set(judges)] : attempts.length ? null : undefined,
    rubrics: rubrics.length ? [...new Set(rubrics)] : attempts.length ? null : undefined,
  };
}
function caseState(left: CaseReport | undefined, right: CaseReport | undefined, changes: { inputs: Status; fixture: Status } | null) {
  if (!left) return 'right-only';
  if (!right) return 'left-only';
  if (left.idSource !== 'stable' || right.idSource !== 'stable') return 'uncertain identity';
  if (changes?.inputs === 'changed' || changes?.fixture === 'changed') return 'changed inputs';
  if (changes?.inputs === 'match' && changes.fixture === 'match') return 'paired';
  return 'uncertain inputs';
}

export function compareReports(left: ComparisonReport, right: ComparisonReport, paths?: { left: string; right: string }) {
  const index = (run: ComparisonReport, side: 'left' | 'right') => {
    const m = new Map<string, CaseReport>();
    for (const c of run.cases) {
      if (m.has(c.id)) throw Error((paths ? paths[side] + ': ' : '') + 'Duplicate case ID: ' + c.id + ' in ' + side + ' report');
      m.set(c.id, c);
    }
    return m;
  };
  const a = index(left, 'left'), b = index(right, 'right');
  const cases = [...new Set([...a.keys(), ...b.keys()])].sort().map(id => {
    const l = a.get(id), r = b.get(id);
    const before = l && data(l), after = r && data(r);
    const changes = before && after ? {
      fixture: presence(before.fixture, after.fixture),
      config: status(before.config, after.config),
      inputs: status(before.inputs, after.inputs),
      trials: status(before.denominator, after.denominator),
      judges: presence(before.judges, after.judges),
      rubrics: presence(before.rubrics, after.rubrics),
    } : null;
    return { id, name: l?.name ?? r?.name, state: caseState(l, r, changes), before, after, changes,
      passRateChangePoints: before && after && before.denominator && after.denominator && before.passed != null && after.passed != null ? 100 * (after.passed / after.denominator - before.passed / before.denominator) : null };
  });
  const unknown = { group: 'unknown' } as const;
  const multiple = { group: 'multiple' } as const;
  const agentOf = (d: ReturnType<typeof data>) =>
    !d.agent ? unknown : d.agent.length > 1 ? multiple : d.agent[0]!;
  const summarize = (side: 'before' | 'after') => {
    const groups = new Map<ReturnType<typeof agentOf>, { passed: number; denominator: number; errors: number; cases: number; durations: number[]; incomplete: boolean }>();
    for (const row of cases) {
      const d = row[side];
      if (!d) continue;
      const key = agentOf(d);
      const g = groups.get(key) ?? { passed: 0, denominator: 0, errors: 0, cases: 0, durations: [], incomplete: false };
      g.cases++;
      g.errors += d.errors;
      if (d.passed == null || d.denominator == null) g.incomplete = true;
      else { g.passed += d.passed; g.denominator += d.denominator; }
      g.durations.push(...d.durations);
      groups.set(key, g);
    }
    return new Map([...groups].map(([key, g]) => {
      const durations = g.durations.sort((x, y) => x - y), n = durations.length;
      const { durations: _, ...counts } = g;
      return [key, { ...counts, medianMs: n ? (durations[Math.floor((n - 1) / 2)]! + durations[Math.floor(n / 2)]!) / 2 : null }] as const;
    }));
  };
  const leftAgents = summarize('before'), rightAgents = summarize('after');
  const rate = (d: ReturnType<typeof data>) => d.passed != null && d.denominator ? d.passed / d.denominator : null;
  /**
   * Require a stable pair with matching inputs, fixture, single adapter, judges and rubrics,
   * complete counts and no configuration blocks. Model and config differences are reported
   * separately. Trial counts may differ because each case has equal weight.
   */
  const comparableCase = ({ state, changes, before, after }: typeof cases[number]) => {
    if (!before || !after || before.blocked || after.blocked) return false;
    const adapter = agentOf(before);
    return state === 'paired' && changes?.judges === 'match' && changes.rubrics === 'match'
      && typeof adapter === 'string' && adapter === agentOf(after)
      && rate(before) != null && rate(after) != null;
  };
  const mean = (xs: number[]) => xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : null;
  const keys = new Set([...leftAgents.keys(), ...rightAgents.keys()]);
  const adapters = [...keys].filter(key => typeof key === 'string').sort();
  const groups = [unknown, multiple].filter(key => keys.has(key));
  const agents = [...adapters, ...groups].map(id => {
    const before = leftAgents.get(id), after = rightAgents.get(id);
    const shared = cases.filter(row => row.before && comparableCase(row) && agentOf(row.before) === id);
    const mine = (d: ReturnType<typeof data> | undefined) => d !== undefined && agentOf(d) === id;
    const comparable = {
      cases: shared.length,
      // Each shared case weighs the same on both sides, so changing a case's trial count can't move the change.
      before: mean(shared.map(row => rate(row.before!)!)),
      after: mean(shared.map(row => rate(row.after!)!)),
      addedCases: cases.filter(row => row.state === 'right-only' && mine(row.after)).length,
      removedCases: cases.filter(row => row.state === 'left-only' && mine(row.before)).length,
      excludedCases: cases.filter(row => row.before && row.after && !comparableCase(row) && (mine(row.before) || mine(row.after))).length,
    };
    const raw = typeof id === 'string' && before && after && !before.incomplete && !after.incomplete && before.denominator && after.denominator ? 100 * (after.passed / after.denominator - before.passed / before.denominator) : null;
    return { ...(typeof id === 'string' ? { id } : { id: null, group: id.group }), before, after, comparable,
      passRateChangePoints: comparable.before != null && comparable.after != null ? 100 * (comparable.after - comparable.before) : null,
      rawPassRateChangePoints: raw };
  });
  return { version: 1, leftErrors: left.errors, rightErrors: right.errors, agents, cases };
}
export async function compareCommand(left: string, right: string, format: string) {
  if (!['terminal', 'json'].includes(format)) throw Error('Use --reporter terminal or json.');
  const result = compareReports(await read(left), await read(right), { left, right });
  if (format === 'json') return console.log(JSON.stringify(result, null, 2));
  const metric = (d: typeof result.cases[number]['before']) => d
    ? `${d.passed ?? '?'}/${d.denominator ?? '?'} passed, ${d.errors} errors, median ${d.medianMs ?? '?'} ms, model ${d.model?.join(', ') ?? 'unknown'}` : 'absent';
  console.log('Agents:');
  for (const agent of result.agents) {
    const summary = (v: typeof agent.before) => v ? `${v.passed}/${v.denominator} passed, ${v.errors} errors, median ${v.medianMs ?? '?'} ms${v.incomplete ? ' (incomplete)' : ''}` : 'absent';
    const points = (v: number | null) => v == null ? 'unavailable' : v.toFixed(2) + ' percentage points';
    const percent = (v: number | null) => v == null ? '?' : (100 * v).toFixed(2) + '%';
    const c = agent.comparable;
    console.log(`  ${agent.id ?? '[' + agent.group + ' agents]'}: left ${summary(agent.before)}; right ${summary(agent.after)}; raw change ${points(agent.rawPassRateChangePoints)}`);
    console.log(`    shared comparable cases: ${c.cases}, mean case pass rate left ${percent(c.before)}, right ${percent(c.after)}; change ${points(agent.passRateChangePoints)}`);
    console.log(`    added ${c.addedCases}, removed ${c.removedCases}, excluded ${c.excludedCases} (changed or uncertain conditions)`);
  }
  const condition = (value: Status | undefined) => value === 'match' ? 'unchanged' : value === 'changed' ? 'changed' : 'unknown (missing or redacted)';
  for (const row of result.cases) {
    console.log(`\n${row.name} (${row.id}): ${row.state}`);
    console.log('  left:  ' + metric(row.before));
    console.log('  right: ' + metric(row.after));
    if (row.changes && (row.state === 'changed inputs' || row.state === 'uncertain inputs'))
      console.log(`  changed test conditions\n    agent input: ${condition(row.changes.inputs)}\n    fixture: ${condition(row.changes.fixture)}`);
    if (row.changes) console.log('  comparison: ' + Object.entries(row.changes).map(([key, value]) => key + ': ' + value).join(', ') + `; ${row.state === 'paired' ? 'pass rate change' : 'raw pass rate change (not comparable)'}: ${row.passRateChangePoints == null ? 'unknown' : row.passRateChangePoints.toFixed(2) + ' percentage points'}`);
    for (const [label, d] of [['left', row.before], ['right', row.after]] as const)
      for (const trial of d?.evidence ?? []) console.log(`  ${label} trial ${trial.trial} (${trial.verdict}): ${trial.artifacts.join(', ') || 'no artifact'}`);
  }
  for (const error of result.leftErrors) console.log('  left run error: ' + error);
  for (const error of result.rightErrors) console.log('  right run error: ' + error);
}
