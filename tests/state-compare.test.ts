import { test, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { defineAdapter, runAgent, runTrials } from '../src/index.js';
import { comparableState } from '../src/state-compare.js';
import { compareTraces } from '../src/trace-diff.js';
import { terminal, type RunReport } from '../src/report.js';
import { compareBaseline, saveBaseline } from './support/baselines.js';

const order = (status: string, updatedAt: string) => ({
  id: 'O-1',
  status,
  updatedAt,
  items: [{ id: 'x1', sku: 'A' }, { id: 'x2', sku: 'B' }],
});
// Declares full coverage, so a trace diff of two runs that differ only in state is conclusive.
const agent = defineAdapter({ name: 'writer', capabilities: { tools: 'complete', models: 'complete' }, execute: () => 'ok' });
const withState = (state: Record<string, unknown>) => runAgent(agent, { input: 'go', state: () => state });

test('ignore paths leave out fields, array items and whole entries', async () => {
  const record = await withState({ order: order('paid', 't1'), session: { token: 's' } });
  expect(comparableState(record, ['order.updatedAt', 'order.items.*.id', 'session'])).toEqual({
    order: { id: 'O-1', status: 'paid', items: [{ sku: 'A' }, { sku: 'B' }] },
  });
  expect(comparableState(record, ['order.items.0'])).toMatchObject({ order: { items: [null, { id: 'x2' }] } });
  expect(comparableState(await runAgent(() => 'ok', { input: 'go' }))).toBeUndefined();
});

test('trace diffs compare state, minus ignored paths', async () => {
  const [paid, later, refunded] = await Promise.all([
    withState({ order: order('paid', 't1') }),
    withState({ order: order('paid', 't2') }),
    withState({ order: order('refunded', 't1') }),
  ]);
  expect(compareTraces(paid, later)).toMatchObject({
    verdict: 'fail',
    findings: [{ path: 'state.order.updatedAt', left: 't1', right: 't2' }],
  });
  expect(compareTraces(paid, later, { ignoreState: ['order.updatedAt'] }).verdict).toBe('pass');
  expect(compareTraces(paid, refunded, { ignoreState: ['order.updatedAt'] }).findings).toEqual([
    { path: 'state.order.status', kind: 'difference', left: 'paid', right: 'refunded' },
  ]);
  const none = await runAgent(agent, { input: 'go' });
  // State on one side only is missing evidence, not a difference.
  expect(compareTraces(paid, none)).toMatchObject({
    verdict: 'inconclusive',
    findings: [{ path: 'state', kind: 'unknown' }],
  });
  expect(compareTraces(paid, later, { keys: ['updatedAt'] })).toMatchObject({ verdict: 'inconclusive' });
});

async function runOf(...states: Record<string, unknown>[]): Promise<RunReport> {
  let trial = 0;
  const report = await runTrials(async (env) => {
    env.records.push(await withState(states[trial++ % states.length]!));
  }, { trials: states.length });
  return {
    version: 1,
    errors: [],
    exitCode: 0,
    cases: [{ id: 'a', name: 'case', location: 'file', verdict: 'pass', message: '', report: { ...report, fixtureHash: 'f', configHash: 'c', testId: 'a' } }],
  };
}

test('baselines flag a change in the state the agent left, minus ignored paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'state-baselines-'));
  try {
    await saveBaseline(dir, 'before', await runOf({ order: order('paid', 't1') }), ['order.updatedAt']);
    const same = await compareBaseline(dir, 'before', await runOf({ order: order('paid', 't2') }), undefined, ['order.updatedAt']);
    expect(same[0]!.stateChanged).toBe(false);
    const changed = await runOf({ order: order('refunded', 't1') });
    changed.comparison = await compareBaseline(dir, 'before', changed, undefined, ['order.updatedAt']);
    expect(changed.comparison[0]!.stateChanged).toBe(true);
    // Comparing without the baseline's ignore list is reported, not flagged as a state change.
    expect((await compareBaseline(dir, 'before', await runOf({ order: order('paid', 't2') })))[0]).toMatchObject({
      stateChanged: false,
      stateIgnoreChanged: true,
    });
    // A real change in the same run as an ignore edit still warns: the current run is counted with the baseline's list.
    expect((await compareBaseline(dir, 'before', await runOf({ order: order('refunded', 't1') }), undefined, ['other']))[0]).toMatchObject({
      stateChanged: true,
      stateIgnoreChanged: true,
    });
    changed.comparison[0]!.rules = [];
    expect(terminal(changed)).toContain('WARNING the state the agent left changed');
    const ignored = await runOf({ order: order('paid', 't2') });
    ignored.comparison = await compareBaseline(dir, 'before', ignored);
    ignored.comparison[0]!.rules = [];
    expect(terminal(ignored)).toContain('NOTE state.ignore changed; state compared using the baseline list. Save a new baseline.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a baseline saved without state does not report a state change once there is state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'state-baselines-'));
  try {
    const bare = await runTrials(async (env) => void env.records.push(await runAgent(agent, { input: 'go' })), { trials: 1 });
    const run: RunReport = {
      version: 1,
      errors: [],
      exitCode: 0,
      cases: [{ id: 'a', name: 'case', location: 'file', verdict: 'pass', message: '', report: { ...bare, fixtureHash: 'f', configHash: 'c', testId: 'a' } }],
    };
    const saved = JSON.parse(await readFile(await saveBaseline(dir, 'bare', run), 'utf8'));
    expect(saved.cases[0].stateCounts).toEqual({});
    const stateful = await runOf({ order: order('paid', 't1') });
    stateful.cases[0]!.report!.testId = 'a';
    expect((await compareBaseline(dir, 'bare', stateful))[0]).toMatchObject({ state: 'matched', stateChanged: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the terminal report shows state for a failed attempt, and the JSON report keeps it on the record', async () => {
  const run = await runOf({ row: { written: false, note: 'x'.repeat(200) } });
  const c = run.cases[0]!;
  c.verdict = 'fail';
  c.report!.trials[0]!.attempts[0]!.verdict = 'fail';
  const compact = terminal(run);
  expect(compact).toMatch(/state row \{"written":false,"note":"x+…/);
  expect(terminal(run, { verbose: true })).toContain('x'.repeat(200));
  const json = JSON.parse(JSON.stringify(run)) as RunReport;
  expect(json.cases[0]!.report!.trials[0]!.attempts[0]!.records[0]!.state?.[0]).toMatchObject({ name: 'row' });
});

test('state.ignore takes dot paths', async () => {
  const { defineConfig } = await import('../src/index.js');
  expect(defineConfig({ state: { ignore: ['order.items.*.id'] } }).state?.ignore).toEqual(['order.items.*.id']);
  expect(() => defineConfig({ state: { ignore: ['order..id'] } })).toThrow(/dot path/);
});

test('a state entry or key named __proto__ is compared as data', async () => {
  const one = JSON.parse('{"__proto__": 1, "cart": {"__proto__": {"n": 1}, "updatedAt": "t1"}}');
  const two = JSON.parse('{"__proto__": 2, "cart": {"__proto__": {"n": 2}, "updatedAt": "t1"}}');
  const [left, right] = await Promise.all([withState(one), withState(two)]);
  expect(Object.keys(comparableState(left, ['cart.updatedAt'])!)).toEqual(['__proto__', 'cart']);
  expect(compareTraces(left, right, { ignoreState: ['cart.updatedAt'] }).verdict).toBe('fail');
  const dir = await mkdtemp(join(tmpdir(), 'state-baselines-'));
  try {
    await saveBaseline(dir, 'proto', await runOf(one), ['cart.updatedAt']);
    const changed = await compareBaseline(dir, 'proto', await runOf(two), undefined, ['cart.updatedAt']);
    expect(changed[0]!.stateChanged).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stateChanged compares how often each state appears', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'state-baselines-'));
  const ignore = ['order.updatedAt'];
  const state = (status: string) => ({ order: order(status, 't1') });
  const [paid, pending, refunded] = [state('paid'), state('pending'), state('refunded')];
  const checks = { minSamples: 3 };
  const changed = async (run: Record<string, unknown>[], withChecks: typeof checks | undefined) =>
    (await compareBaseline(dir, 'mostly-paid', await runOf(...run), withChecks, ignore))[0]!.stateChanged;
  try {
    await saveBaseline(dir, 'mostly-paid', await runOf(paid, paid, paid, paid, pending), ignore);
    expect(await changed([paid, paid, paid, paid, paid], checks)).toBe(false);
    expect(await changed([paid, paid, refunded, refunded, refunded], checks)).toBe(true);
    // Below minSamples or with no checks, only a run that shares no state warns.
    expect(await changed([paid, paid, refunded], undefined)).toBe(false);
    expect(await changed([refunded], undefined)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('baselines store state.ignore sorted and deduplicated; version 3 baselines keep the set rule', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'state-baselines-'));
  const paid = { order: order('paid', 't1') };
  const sorted = ['order.items.*.id', 'order.updatedAt'];
  try {
    const path = await saveBaseline(dir, 'v4', await runOf(paid), ['order.updatedAt', 'order.items.*.id', 'order.updatedAt']);
    const saved = JSON.parse(await readFile(path, 'utf8'));
    expect(saved).toMatchObject({ version: 4, stateIgnore: sorted });
    expect((await compareBaseline(dir, 'v4', await runOf(paid), undefined, sorted))[0]!.stateIgnoreChanged).toBe(false);
    const [fp] = Object.keys(saved.cases[0].stateCounts);
    const v3 = { version: 3, cases: saved.cases.map(({ stateCounts, ...rest }: Record<string, unknown>) => ({ ...rest, states: [fp!] })) };
    await writeFile(join(dir, 'baselines', 'v3.json'), JSON.stringify(v3));
    const refunded = await runOf({ order: order('refunded', 't1') });
    expect((await compareBaseline(dir, 'v3', refunded, undefined, sorted))[0]).toMatchObject({ stateChanged: true, stateIgnoreChanged: false });
    // v3 didn't store the list, so a different one is not a change.
    // Known limitation: the ignore list changes the fingerprints, so an unchanged state still differs.
    expect((await compareBaseline(dir, 'v3', await runOf(paid), undefined, ['other']))[0]).toMatchObject({ stateChanged: true, stateIgnoreChanged: false });
    // Set rule: a second state appearing differs from the baseline's single state.
    const mixed = await runOf(paid, paid, { order: order('refunded', 't1') });
    expect((await compareBaseline(dir, 'v3', mixed, undefined, sorted))[0]!.stateChanged).toBe(true);
    expect((await compareBaseline(dir, 'v3', await runOf(paid, paid), undefined, sorted))[0]!.stateChanged).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
