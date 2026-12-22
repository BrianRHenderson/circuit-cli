import { describe, expect, it } from 'vitest';
import { compareReports, parseComparisonReport, type ComparisonReport } from '../src/commands/compare.js';

const run = (cases: ComparisonReport['cases']): ComparisonReport => ({ version: 1, cases, errors: [], exitCode: 0 });
const row = (id: string, passed: number, fixtureHash: string | null = 'fixture') => ({
  id, name: id, idSource: 'stable', verdict: 'pass', location: '', message: '',
  report: { planned: 2, passed, errors: 0, fixtureHash, trials: [], metrics: { median: null } },
});
describe('offline report comparison', () => {
  it('pairs stable IDs, reports percentage points and missing metadata, and lists unmatched cases', () => {
    const result = compareReports(run([row('a', 1), row('left', 2)]), run([row('a', 2), row('right', 1)]));
    expect(result.cases[0]).toMatchObject({ id: 'a', passRateChangePoints: 50, changes: { fixture: 'match', inputs: 'unknown', judges: 'unknown' } });
    expect(result.cases.map(c => c.state)).toEqual(['uncertain inputs', 'left-only', 'right-only']);
  });
  it('retains evidence for tied scores and detects changed inputs independently of models', () => {
    const withTrial = (input: string, model: string, path: string) => {
      const c = row('case', 1);
      return { ...c, report: { ...c.report, trials: [{ trial: 1, verdict: 'pass', attempts: [{ artifacts: [path], findings: [], records: [{ input, metrics: { durationMs: 5 }, provenance: { adapter: 'agent', agentHash: null, requestedModel: model, modelVersion: null, redacted: false } }] }] }] } };
    };
    const result = compareReports(run([withTrial('one', 'model-a', 'left.json')]), run([withTrial('two', 'model-b', 'right.json')]));
    expect(result.cases[0]).toMatchObject({ state: 'changed inputs', passRateChangePoints: 0, changes: { inputs: 'changed' }, before: { model: ['model-a'], evidence: [{ artifacts: ['left.json'] }] }, after: { model: ['model-b'], evidence: [{ artifacts: ['right.json'] }] } });
    // Changed inputs leave no comparable case, so the agent change is unavailable rather than zero.
    expect(result.agents[0]).toMatchObject({ id: 'agent', rawPassRateChangePoints: 0, passRateChangePoints: null, comparable: { cases: 0, excludedCases: 1 } });
  });
  it('rejects duplicate IDs and marks fallback identities as uncertain', () => {
    expect(() => compareReports(run([row('a', 1), row('a', 1)]), run([]))).toThrow('Duplicate case ID');
    const fallback = { ...row('a', 1), idSource: 'vitest' };
    expect(compareReports(run([fallback]), run([fallback])).cases[0]?.state).toBe('uncertain identity');
  });
  it('identifies the report containing a duplicate', () => {
    expect(() => compareReports(run([]), run([row('x', 1), row('x', 2)]))).toThrow('x in right report');
  });

  it('separates fixture, judge and rubric changes and includes retries in agent medians', () => {
    const report = (fixture: string, judge: string, expected: string, redacted = false, adapter = 'agent') => {
      const item = row('x', 1, fixture);
      const attempt = (name: string, durationMs: number) => ({
        artifacts: [], findings: [{ expected, evaluation: { evaluator: 'grader', judge: { hash: judge } } }],
        records: [{
          input: 'same', metrics: { durationMs },
          provenance: { adapter: name, redacted, agentHash: null, requestedModel: null, modelVersion: null },
        }],
      });
      const trials = [{ trial: 1, verdict: 'pass', attempts: [attempt('agent', 10), attempt(adapter, 30)] }];
      return run([{ ...item, report: { ...item.report, trials } }]);
    };
    const left = report('a', 'j', 'r');
    const fixture = compareReports(left, report('b', 'j', 'r'));
    expect(fixture.cases[0]).toMatchObject({
      state: 'changed inputs', changes: { inputs: 'match', fixture: 'changed', judges: 'match', rubrics: 'match' },
    });
    expect(fixture.agents[0]?.before?.medianMs).toBe(20);
    const changed = compareReports(left, report('a', 'k', 's', true, 'other'));
    expect(changed.cases[0]).toMatchObject({
      state: 'uncertain inputs', changes: { inputs: 'unknown', judges: 'changed', rubrics: 'changed' },
    });
    expect(changed.agents).toContainEqual(expect.objectContaining({ id: null, group: 'multiple' }));
  });
});

describe('comparable-case agent pass rates', () => {
  type Finding = { expected?: unknown; evaluation?: { evaluator: unknown; judge?: { hash: string } } };
  const trial = (n: number, verdict: string, opts: { adapter?: string; input?: unknown; findings?: Finding[]; model?: string; redacted?: boolean } = {}) => ({
    trial: n, verdict, attempts: [{ artifacts: [`t${n}.json`], findings: opts.findings ?? [], records: [{
      input: opts.input ?? 'in', metrics: { durationMs: 1 },
      provenance: { adapter: opts.adapter ?? 'agent', agentHash: null, requestedModel: opts.model ?? null, modelVersion: null, redacted: opts.redacted ?? false },
    }] }],
  });
  /** A case with `passed` of `planned` trials passing; `fixtureHash: null` means the test has no fixture. */
  const kase = (id: string, passed: number, planned = 1, opts: Parameters<typeof trial>[2] & { fixtureHash?: string | null } = {}) => ({
    id, name: id, idSource: 'stable', verdict: passed === planned ? 'pass' : 'fail',
    report: { planned, passed, errors: 0, fixtureHash: opts.fixtureHash === undefined ? null : opts.fixtureHash, metrics: { median: null },
      trials: Array.from({ length: planned }, (_, i) => trial(i + 1, i < passed ? 'pass' : 'fail', opts)) },
  });
  const agent = (r: ReturnType<typeof compareReports>, id = 'agent') => r.agents.find(a => a.id === id)!;

  it('keeps real adapter names separate from missing and mixed adapter groups', () => {
    const adapter = 'unknown or multiple agents';
    const mixed = kase('mixed', 1, 2);
    mixed.report.trials[1] = trial(2, 'fail', { adapter });
    const report = (passed: number) => run([row('missing', 0), mixed, kase('real', passed, 1, { adapter })]);
    const result = compareReports(report(0), report(1));
    expect(result.agents).toMatchObject([
      { id: adapter, rawPassRateChangePoints: 100 },
      { id: null, group: 'unknown', rawPassRateChangePoints: null },
      { id: null, group: 'multiple', rawPassRateChangePoints: null },
    ]);
  });

  it.each([{ passed: 2 }, { errors: 2 }, { passed: 0.5 }, { planned: 1.5 }, { errors: 0.5 }, { errors: 1 }])(
    'rejects impossible trial counts %j', counts => {
      const item = kase('a', 1);
      Object.assign(item.report, counts);
      expect(() => parseComparisonReport(run([item]))).toThrow('invalid Circuit JSON test report');
    },
  );

  it('distinguishes additions and removals from unrecorded metadata', () => {
    const bare = run([kase('a', 1)]);
    const configured = run([kase('a', 1, 1, {
      fixtureHash: 'fixture', findings: [{ evaluation: { evaluator: 'judge' }, expected: 'rule' }],
    })]);
    for (const result of [compareReports(bare, configured), compareReports(configured, bare)]) {
      expect(result.cases[0]).toMatchObject({
        state: 'changed inputs', changes: { inputs: 'match', fixture: 'changed', judges: 'changed', rubrics: 'changed' },
      });
    }
    delete configured.cases[0]!.report!.fixtureHash;
    expect(compareReports(bare, configured).cases[0]).toMatchObject({
      state: 'uncertain inputs', changes: { fixture: 'unknown' },
    });
  });

  it('keeps configuration-blocked trials in raw counts only', () => {
    const partial = kase('a', 1, 2);
    const blocked = parseComparisonReport(run([{ ...partial, verdict: 'error', report: {
      ...partial.report, errors: 1, trials: [
        trial(1, 'pass'), { trial: 2, verdict: 'error', configurationError: true, attempts: [] },
      ],
    } }]));
    const complete = run([kase('a', 2, 2)]);
    expect(agent(compareReports(blocked, complete))).toMatchObject({
      before: { passed: 1, denominator: 2, errors: 1 }, rawPassRateChangePoints: 50,
      comparable: { cases: 0, excludedCases: 1 }, passRateChangePoints: null,
    });
    expect(agent(compareReports(complete, blocked)).passRateChangePoints).toBeNull();
  });

  it('does not report an improvement when a failing case is removed and a passing one added', () => {
    const result = compareReports(run([kase('a', 1), kase('b', 0)]), run([kase('a', 1), kase('c', 1)]));
    const a = agent(result);
    expect(a.before).toMatchObject({ passed: 1, denominator: 2 });
    expect(a.after).toMatchObject({ passed: 2, denominator: 2 });
    expect(a.rawPassRateChangePoints).toBe(50);
    expect(a.comparable).toMatchObject({ cases: 1, before: 1, after: 1, addedCases: 1, removedCases: 1, excludedCases: 0 });
    expect(a.passRateChangePoints).toBe(0);
  });

  it('reports genuine improvements and regressions on shared cases', () => {
    expect(agent(compareReports(run([kase('a', 0), kase('b', 1)]), run([kase('a', 1), kase('b', 1)]))).passRateChangePoints).toBe(50);
    expect(agent(compareReports(run([kase('a', 1)]), run([kase('a', 0)]))).passRateChangePoints).toBe(-100);
  });

  it('returns null, not zero, when no comparable cases exist', () => {
    const a = agent(compareReports(run([kase('a', 1)]), run([kase('b', 1)])));
    expect(a.comparable).toMatchObject({ cases: 0, before: null, after: null });
    expect(a.passRateChangePoints).toBeNull();
  });

  it('weights each shared case equally so trial counts alone cannot move the change', () => {
    // Same per-case pass rates (100% and 50%); only the trial counts differ.
    const result = compareReports(run([kase('a', 1, 1), kase('b', 1, 2)]), run([kase('a', 8, 8), kase('b', 1, 2)]));
    const a = agent(result);
    expect(a.rawPassRateChangePoints).not.toBe(0);
    expect(a.comparable).toMatchObject({ cases: 2, before: 0.75, after: 0.75 });
    expect(a.passRateChangePoints).toBe(0);
    expect(result.cases.find(c => c.id === 'a')?.changes?.trials).toBe('changed');
  });

  it('excludes cases with missing or redacted inputs or changed fixtures, and keeps them visible', () => {
    const result = compareReports(
      run([kase('a', 1), kase('b', 0, 1, { redacted: true }), kase('c', 0, 1, { fixtureHash: 'f1' })]),
      run([kase('a', 1), kase('b', 1, 1, { redacted: true }), kase('c', 1, 1, { fixtureHash: 'f2' })]));
    expect(agent(result).comparable).toMatchObject({ cases: 1, excludedCases: 2 });
    expect(agent(result).passRateChangePoints).toBe(0);
    expect(result.cases.map(c => c.state)).toEqual(['paired', 'uncertain inputs', 'changed inputs']);
  });

  it('treats tests without fixtures or judges as comparable, but not changed judges or rubrics', () => {
    const judged = (hash: string, expected = 'r') => ({ findings: [{ expected, evaluation: { evaluator: { provider: 'p', model: 'm' }, judge: { hash } } }] });
    const plain = compareReports(run([kase('a', 0)]), run([kase('a', 1)]));
    expect(plain.cases[0]).toMatchObject({ state: 'paired', changes: { fixture: 'match', judges: 'match', rubrics: 'match' } });
    expect(agent(plain).passRateChangePoints).toBe(100);
    const changedJudge = compareReports(run([kase('a', 0, 1, judged('j'))]), run([kase('a', 1, 1, judged('k'))]));
    expect(changedJudge.cases[0]?.changes?.judges).toBe('changed');
    expect(agent(changedJudge).comparable).toMatchObject({ cases: 0, excludedCases: 1 });
    expect(agent(changedJudge).passRateChangePoints).toBeNull();
    const changedRubric = compareReports(run([kase('a', 0, 1, judged('j', 'r'))]), run([kase('a', 1, 1, judged('j', 's'))]));
    expect(changedRubric.cases[0]?.changes?.rubrics).toBe('changed');
    expect(agent(changedRubric).passRateChangePoints).toBeNull();
  });

  it('compares models under one adapter but never across adapters', () => {
    const models = compareReports(run([kase('a', 0, 1, { model: 'm1' })]), run([kase('a', 1, 1, { model: 'm2' })]));
    expect(agent(models).passRateChangePoints).toBe(100);
    const adapters = compareReports(run([kase('a', 0, 1, { adapter: 'x' }), kase('b', 1, 1, { adapter: 'y' })]),
      run([kase('a', 1, 1, { adapter: 'y' }), kase('b', 1, 1, { adapter: 'y' })]));
    expect(agent(adapters, 'y').comparable).toMatchObject({ cases: 1, excludedCases: 1 });
    expect(agent(adapters, 'x').comparable).toMatchObject({ cases: 0, excludedCases: 1 });
    expect(agent(adapters, 'x').passRateChangePoints).toBeNull();
  });
});

describe('judge identity with sampled appeals', () => {
  const evaluator = (model: string) => ({ provider: 'openai', model });
  const finding = (first: string, appealedBy?: string, verdict = 'pass') => ({
    expected: 'rubric',
    evaluation: appealedBy
      ? { verdict, evaluator: evaluator(appealedBy), judge: { hash: 'j' }, appeal: { status: 'upheld', rate: 0.1, original: { verdict, explanation: 'x', evidence: [], evaluator: evaluator(first) } } }
      : { verdict, evaluator: evaluator(first), judge: { hash: 'j' } },
  });
  const report = (...findings: ReturnType<typeof finding>[]) => run([{ ...row('x', 1, null), report: { ...row('x', 1, null).report, planned: 1, trials: [{ trial: 1, verdict: 'pass', attempts: [{
    artifacts: [], findings, records: [{ input: 'i', metrics: { durationMs: 1 }, provenance: { adapter: 'agent', agentHash: null, requestedModel: null, modelVersion: null, redacted: false } }] }] }] } }]);
  const judges = (l: ComparisonReport, r: ComparisonReport) => compareReports(l, r).cases[0]?.changes?.judges;

  it('ignores an appeal sampled in only one report', () => {
    expect(judges(report(finding('first', 'appeals')), report(finding('first')))).toBe('match');
    expect(judges(report(finding('first')), report(finding('first', 'appeals')))).toBe('match');
  });
  it('ignores different sampled appeal outcomes with the same original evaluator', () => {
    const overturned = finding('first', 'appeals', 'fail');
    (overturned.evaluation as { appeal: { status: string } }).appeal.status = 'overturned';
    expect(judges(report(finding('first', 'appeals')), report(overturned))).toBe('match');
  });
  it('detects a genuine change of the original evaluator and keeps legacy reports working', () => {
    expect(judges(report(finding('first', 'appeals')), report(finding('second', 'appeals')))).toBe('changed');
    expect(judges(report(finding('first')), report(finding('second')))).toBe('changed');
  });
  it('keeps appeal metadata through report validation', async () => {
    const { parseComparisonReport } = await import('../src/commands/compare.js');
    const parsed = parseComparisonReport(report(finding('first', 'appeals')));
    expect(parsed.cases[0]?.report?.trials[0]?.attempts[0]?.findings[0]?.evaluation?.appeal).toMatchObject({ original: { evaluator: evaluator('first') } });
  });
});
