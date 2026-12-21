import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { fingerprint } from '../records.js';

const attemptSchema = z.object({
  artifacts: z.array(z.string()),
  findings: z.array(z.object({ expected: z.unknown().optional(), evaluation: z.object({ evaluator: z.unknown(), judge: z.object({ hash: z.string() }).optional() }).optional() })),
  records: z.array(z.object({ input: z.unknown().optional(), metrics: z.object({ durationMs: z.number().nonnegative() }), provenance: z.object({ redacted: z.boolean(), agentHash: z.string().nullable(), requestedModel: z.string().nullable(), modelVersion: z.string().nullable(), adapter: z.string() }) })),
});
const trialSchema = z.object({ trial: z.number(), verdict: z.string(), attempts: z.array(attemptSchema) });
const caseSchema = z.object({ id: z.string().min(1), name: z.string(), verdict: z.string(), idSource: z.string().optional(), report: z.object({ planned: z.number().positive(), passed: z.number().nonnegative(), errors: z.number().nonnegative(), fixtureHash: z.string().nullable().optional(), configHash: z.string().optional(), trials: z.array(trialSchema), metrics: z.object({ median: z.number().nullable() }) }).optional() });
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
function data(c: CaseReport) {
  const r = c.report;
  const trials = r?.trials ?? [];
  const attempts = trials.flatMap(t => t.attempts);
  const records = attempts.flatMap(a => a.records);
  const inputs = records.length && records.every(x => x.input !== undefined && !x.provenance.redacted)
    ? [...new Set(records.map(x => fingerprint(x.input)))].sort() : null;
  const findings = attempts.flatMap(a => a.findings);
  const judges = findings.map(f => f.evaluation && fingerprint([f.evaluation.evaluator ?? null, f.evaluation.judge?.hash ?? null])).filter(Boolean).sort();
  const rubrics = findings.filter(f => f.evaluation && f.expected != null).map(f => fingerprint(f.expected)).sort();
  const agents = [...new Set(records.map(x => x.provenance.adapter).filter((x): x is string => !!x))].sort();
  const models = [...new Set(records.map(x => x.provenance.requestedModel ?? x.provenance.modelVersion).filter((x): x is string => !!x))].sort();
  return {
    passed: r?.passed ?? null, denominator: r?.planned ?? null, errors: r?.errors ?? (c.verdict === 'error' ? 1 : 0),
    medianMs: r?.metrics?.median ?? null, agent: agents.length ? agents : null, model: models.length ? models : null,
    evidence: trials.map(t => ({ trial: t.trial, verdict: t.verdict, artifacts: t.attempts.flatMap(a => a.artifacts) })),
    durations: records.map(x => x.metrics.durationMs), inputs, fixture: r?.fixtureHash ?? null, config: r?.configHash ?? null, judges: judges.length ? [...new Set(judges)] : null, rubrics: rubrics.length ? [...new Set(rubrics)] : null,
  };
}
export function compareReports(left: ComparisonReport, right: ComparisonReport) {
  const index = (run: ComparisonReport, side: 'left' | 'right') => {
    const m = new Map<string, CaseReport>();
    for (const c of run.cases) {
      if (m.has(c.id)) throw Error('Duplicate case ID: ' + c.id + ' in ' + side + ' report');
      m.set(c.id, c);
    }
    return m;
  };
  const a = index(left, 'left'), b = index(right, 'right');
  const cases = [...new Set([...a.keys(), ...b.keys()])].sort().map(id => {
    const l = a.get(id), r = b.get(id);
    const before = l && data(l), after = r && data(r);
    const stable = l && r && l.idSource === 'stable' && r.idSource === 'stable';
    const comparable = before && after;
    return { id, name: l?.name ?? r?.name, state: !l ? 'right-only' : !r ? 'left-only' : !stable ? 'uncertain identity' : status(before?.inputs, after?.inputs) === 'changed' || status(before?.fixture, after?.fixture) === 'changed' ? 'changed inputs' : status(before?.inputs, after?.inputs) === 'match' && status(before?.fixture, after?.fixture) === 'match' ? 'paired' : 'uncertain inputs',
      before, after,
      changes: comparable ? { fixture: status(before.fixture, after.fixture), config: status(before.config, after.config), inputs: status(before.inputs, after.inputs), trials: status(before.denominator, after.denominator), judges: status(before.judges, after.judges), rubrics: status(before.rubrics, after.rubrics) } : null,
      passRateChangePoints: comparable && before.denominator && after.denominator && before.passed != null && after.passed != null ? 100 * (after.passed / after.denominator - before.passed / before.denominator) : null };
  });
  const summarize = (side: 'before' | 'after') => {
    const groups = new Map<string, { passed: number; denominator: number; errors: number; cases: number; durations: number[]; incomplete: boolean }>();
    for (const row of cases) {
      const d = row[side];
      if (!d) continue;
      const key = d.agent?.length === 1 ? d.agent[0]! : 'unknown or multiple agents';
      const g = groups.get(key) ?? { passed: 0, denominator: 0, errors: 0, cases: 0, durations: [], incomplete: false };
      g.cases++;
      g.errors += d.errors;
      if (d.passed == null || d.denominator == null) g.incomplete = true;
      else { g.passed += d.passed; g.denominator += d.denominator; }
      g.durations.push(...d.durations);
      groups.set(key, g);
    }
    return Object.fromEntries([...groups].map(([key, g]) => {
      const durations = g.durations.sort((x, y) => x - y), n = durations.length;
      const { durations: _, ...counts } = g;
      return [key, { ...counts, medianMs: n ? (durations[Math.floor((n - 1) / 2)]! + durations[Math.floor(n / 2)]!) / 2 : null }];
    }));
  };
  const leftAgents = summarize('before'), rightAgents = summarize('after');
  const agents = [...new Set([...Object.keys(leftAgents), ...Object.keys(rightAgents)])].sort().map(id => {
    const before = leftAgents[id], after = rightAgents[id];
    return { id, before, after, passRateChangePoints: id !== 'unknown or multiple agents' && before && after && !before.incomplete && !after.incomplete && before.denominator && after.denominator ? 100 * (after.passed / after.denominator - before.passed / before.denominator) : null };
  });
  return { version: 1, leftErrors: left.errors, rightErrors: right.errors, agents, cases };
}
export async function compareCommand(left: string, right: string, format: string) {
  if (!['terminal', 'json'].includes(format)) throw Error('Use --reporter terminal or json.');
  const result = compareReports(await read(left), await read(right));
  if (format === 'json') return console.log(JSON.stringify(result, null, 2));
  const metric = (d: typeof result.cases[number]['before']) => d
    ? `${d.passed ?? '?'}/${d.denominator ?? '?'} passed, ${d.errors} errors, median ${d.medianMs ?? '?'} ms, model ${d.model?.join(', ') ?? 'unknown'}` : 'absent';
  console.log('Agents:');
  for (const agent of result.agents) {
    const summary = (v: typeof agent.before) => v ? `${v.passed}/${v.denominator} passed, ${v.errors} errors, median ${v.medianMs ?? '?'} ms${v.incomplete ? ' (incomplete)' : ''}` : 'absent';
    console.log(`  ${agent.id}: left ${summary(agent.before)}; right ${summary(agent.after)}; change ${agent.passRateChangePoints == null ? 'unknown' : agent.passRateChangePoints.toFixed(2) + ' percentage points'}`);
  }
  for (const row of result.cases) {
    console.log(`\n${row.name} (${row.id}): ${row.state}`);
    console.log('  left:  ' + metric(row.before));
    console.log('  right: ' + metric(row.after));
    if (row.changes) console.log('  comparison: ' + Object.entries(row.changes).map(([key, value]) => key + ': ' + value).join(', ') + `; pass rate change: ${row.passRateChangePoints == null ? 'unknown' : row.passRateChangePoints.toFixed(2) + ' percentage points'}`);
    for (const [label, d] of [['left', row.before], ['right', row.after]] as const)
      for (const trial of d?.evidence ?? []) console.log(`  ${label} trial ${trial.trial} (${trial.verdict}): ${trial.artifacts.join(', ') || 'no artifact'}`);
  }
  for (const error of result.leftErrors) console.log('  left run error: ' + error);
  for (const error of result.rightErrors) console.log('  right run error: ' + error);
}
