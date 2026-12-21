import { describe, expect, it } from 'vitest';
import { compareReports, type ComparisonReport } from '../src/commands/compare.js';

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
    expect(result.agents[0]).toMatchObject({ id: 'agent', passRateChangePoints: 0 });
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
    expect(changed.agents.map(a => a.id)).toContain('unknown or multiple agents');
  });
});
