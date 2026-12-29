import { test, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import {
  collectReport,
  applyBaselineChecks,
  junit,
  terminal,
  classifyTestOutcome,
  exitCode,
  type RunReport,
} from '../src/run-report.js';
import { compareBaseline, saveBaseline } from './support/baselines.js';
import { runTrials, runAgent, defineAdapter, defineConfig } from '../src/index.js';
test('preserves exit precedence including infrastructure and no tests', () => {
  expect(exitCode([])).toBe(2);
  expect(exitCode(['skip', 'pass'])).toBe(0);
  expect(exitCode(['pass', 'inconclusive'])).toBe(3);
  expect(exitCode(['inconclusive', 'fail'])).toBe(1);
  expect(exitCode(['fail', 'error'])).toBe(2);
  expect(exitCode(['fail'], true)).toBe(2);
});
test.each([
  ['skipped', ['Error'], undefined, 'skip'],
  ['passed', ['Error'], undefined, 'pass'],
  ['failed', ['InconclusiveError', 'AssertionError', 'Error'], undefined, 'error'],
  ['failed', ['InconclusiveError', 'AssertionError'], undefined, 'fail'],
  ['failed', ['InconclusiveError'], undefined, 'inconclusive'],
  ['failed', [], 'fail', 'fail'],
  ['failed', [], undefined, 'error'],
] as const)('classifies test state %s and errors %j', (state, names, fallback, expected) => {
  expect(classifyTestOutcome(state, [...names], fallback)).toBe(expected);
});
test('configured secrets stay redacted through reporting and baseline comparison', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'redacted-baseline-'));
  try {
    const name = 'public-marker private-value';
    const report = collectReport(
      {
        errors: [],
        cases: [
          {
            id: 'case',
            project: '',
            file: 'example.test.ts',
            suites: [],
            name,
            fullName: name,
            mode: 'run',
            state: 'failed',
            errors: [{ name: 'AssertionError', message: name }],
          },
        ],
      },
      { secrets: ['private-value'] },
    );
    const path = await saveBaseline(dir, 'reference', report);
    const comparison = await compareBaseline(dir, 'reference', report);
    expect(comparison[0]?.state).toBe('matched');
    applyBaselineChecks(report, comparison);
    for (const output of [terminal(report), JSON.stringify(report), junit(report), await readFile(path, 'utf8')]) {
      expect(output).toContain('public-marker');
      expect(output).not.toContain('private-value');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('matches immutable cases by ID and distinguishes missing and changed fixtures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'baselines-'));
  try {
    const report = await runTrials(() => {}, { trials: 3 });
    const row = {
      id: 'a',
      name: 'case',
      location: 'file',
      verdict: 'pass' as const,
      message: '',
      report: { ...report, fixtureHash: 'a', configHash: 'v1', testId: 'a' },
    };
    const before: RunReport = {
      version: 2,
      errors: [],
      exitCode: 0,
      cases: [row, { ...row, id: 'b' }],
    };
    await saveBaseline(dir, 'v1', before);
    await expect(saveBaseline(dir, 'v1', before)).rejects.toThrow('Baseline v1 already exists');
    const after: RunReport = {
      ...before,
      cases: [
        {
          ...row,
          report: { ...row.report, fixtureHash: 'b', configHash: 'v2' },
        },
        { ...row, id: 'c' },
      ],
    };
    const result = await compareBaseline(dir, 'v1', after);
    expect(result.map((c) => c.state)).toEqual(['fixture changed', 'missing', 'added']);
    expect(result.map((c) => c.id)).toEqual(['a', 'b', 'c']);
    expect(result[0]).toMatchObject({
      configChanged: true,
      before: { sample: 3, passRate: 1, critical: 0 },
    });
    await expect(saveBaseline(dir, '../invalid', after)).rejects.toThrow('Invalid');
    const path = join(dir, 'baselines', 'v1.json');
    const saved = JSON.parse(await readFile(path, 'utf8'));
    saved.cases.push(saved.cases[0]);
    await writeFile(path, JSON.stringify(saved));
    await expect(compareBaseline(dir, 'v1', after)).rejects.toThrow('Duplicate case ID');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('separates estimated model usage and latency from evaluation costs', async () => {
  const report = await runTrials(
    async (env) => {
      env.model.respondWithText('ok', {
        cost: 0.01,
        source: 'estimate',
        pricing: 'v1',
        tokens: 100,
      });
      const agent = defineAdapter<string, string>({
        name: 'usage',
        capabilities: { tools: 'complete', models: 'complete' },
        async execute(input, ctx) {
          await ctx.callModel(input);
          return input;
        },
      });
      env.records.push(await runAgent(agent, { input: 'a' }, env));
    },
    { trials: 2 },
  );
  expect(report.metrics).toMatchObject({
    executions: 2,
    tokens: 200,
    averageCost: 0.01,
    cost: 0.02,
    toolCalls: 0,
    modelCalls: 2,
    evaluator: { calls: 0, cost: null },
    pricing: [
      { source: 'estimate', pricing: 'v1' },
      { source: 'estimate', pricing: 'v1' },
    ],
  });
  expect(report.metrics.p95!).toBeGreaterThanOrEqual(report.metrics.median!);
});

test('validates baseline rules and positive sample requirements', () => {
  for (const value of [-1, Infinity, NaN])
    expect(() =>
      defineConfig({
        baselineChecks: { minSamples: 1, maxCostIncrease: value },
      }),
    ).toThrow();
  expect(() => defineConfig({ baselineChecks: { minSamples: 0, maxCostIncrease: 0 } })).toThrow();
  expect(() => defineConfig({ baselineChecks: { minSamples: 1 } })).toThrow();
});

test('a report holds each record and finding once', async () => {
  const report = await runTrials(
    async (env) => {
      env.records.push(await runAgent(() => 'only-once', { input: null }));
    },
    { trials: 2 },
  );
  expect(report.trials[0]).toMatchObject({
    trial: 1,
    verdict: 'pass',
    attempts: [{ records: [{ output: 'only-once' }] }],
  });
  expect(report.trials[0]).not.toHaveProperty('records');
  expect(report.trials[0]).not.toHaveProperty('findings');
});

test('JUnit has the time and the terminal text of each test, without its records', async () => {
  const trials = await runTrials(
    async (env, trial) => {
      env.records.push(await runAgent(() => 'the whole output', { input: null }));
      if (trial === 2) expect('<b>').toBe('"a" & c');
    },
    { trials: 2 },
  );
  const errored = { id: 'b', name: 'never ran', location: 'b.test.ts', verdict: 'skip' as const, message: '' };
  const output = junit({
    version: 2,
    errors: ['lost worker'],
    exitCode: 2,
    durationMs: 900,
    cases: [
      {
        id: 'a',
        name: 'answers',
        location: 'a.test.ts:3',
        durationMs: 1234.5,
        verdict: trials.verdict,
        message: '1/2 passed.',
        report: { ...trials, testId: 'a', fixtureHash: null, configHash: 'c' },
      },
      errored,
    ],
  });
  expect(output).toContain('<testsuite name="Circuit" tests="3" errors="1" failures="1" skipped="1" time="0.900">');
  expect(output).toContain(
    '<testcase name="answers" classname="a.test.ts:3" time="1.234" status="fail"><failure type="fail">1/2 passed.</failure>',
  );
  expect(output).toContain('1/2 passed (50.0%), 1 failed');
  expect(output).toContain('Trial 2 fail');
  expect(output).toContain('&lt;b&gt;');
  expect(output).not.toContain('the whole output');
  expect(output).toContain(
    '<testcase name="never ran" classname="b.test.ts" status="skip"><skipped type="skip"></skipped></testcase>',
  );
  expect(output).toContain('<testcase name="infrastructure"><error>lost worker</error></testcase>');
});

test('includes baseline decisions and their counts in JUnit reports', () => {
  const decision = { rule: 'maxCostIncrease', baseline: 1, observed: 2, threshold: 0, units: 'cost' };
  const report: RunReport = {
    version: 2,
    errors: [],
    exitCode: 1,
    cases: [{ id: 'a', name: 'case', location: 'test.ts', verdict: 'pass', message: '' }],
    comparison: [
      {
        id: 'a<&',
        state: 'matched',
        configChanged: false,
        agentChanged: false,
        evaluatorChanged: false,
        rules: [
          { ...decision, status: 'fail' },
          { ...decision, rule: 'maxP95IncreaseMs', status: 'inconclusive', reason: 'metric_unavailable' },
          { ...decision, rule: 'maxMedianIncreaseMs', status: 'pass' },
        ],
      },
    ],
  };
  const output = junit(report);
  expect(output).toContain('tests="4" errors="0" failures="1" skipped="1"');
  expect(output).toContain('name="a&lt;&amp; - maxCostIncrease"');
  expect(output).toContain('<failure type="baseline">');
  expect(output).toContain('<skipped type="inconclusive">');
  expect(output).toContain('metric_unavailable');
});

test('enforces per-case thresholds and preserves exit precedence and format agreement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'checks-'));
  try {
    const trial = await runTrials(
      async (env) => {
        env.model.respondWithText('ok', {
          cost: 1,
          source: 'estimate',
          pricing: 'test',
        });
        const adapter = defineAdapter<string, string>({
          name: 'agent',
          capabilities: { tools: 'complete', models: 'complete' },
          async execute(input, ctx) {
            await ctx.callModel(input);
            return input;
          },
        });
        env.records.push(await runAgent(adapter, { input: 'x' }, env));
      },
      { trials: 2 },
    );
    const row = {
      id: 'a',
      name: 'a',
      location: 'x',
      verdict: 'pass' as const,
      message: '',
      report: {
        ...trial,
        fixtureHash: 'fixture',
        configHash: 'config',
        testId: 'a',
      },
    };
    const before: RunReport = {
      version: 2,
      errors: [],
      exitCode: 0,
      cases: [row, { ...row, id: 'b', report: structuredClone(row.report) }],
    };
    await saveBaseline(dir, 'test', before);
    const checks = {
      minSamples: 2,
      maxPassRateDrop: 0,
      maxMedianIncreaseMs: 0,
      maxP95IncreaseMs: 0,
      maxCostIncrease: 0,
      maxModelCallsIncrease: 0,
      maxCriticalIncrease: 0,
    };
    const same = await compareBaseline(dir, 'test', before, checks);
    expect(same.flatMap((c) => c.rules!).every((r) => r.status === 'pass')).toBe(true);
    for (const [field, rule, delta] of [
      ['passRate', 'maxPassRateDrop', -0.25],
      ['median', 'maxMedianIncreaseMs', 1],
      ['p95', 'maxP95IncreaseMs', 1],
      ['cost', 'maxCostIncrease', 1],
      ['modelCalls', 'maxModelCallsIncrease', 1],
      ['criticalViolations', 'maxCriticalIncrease', 1],
    ] as const) {
      const report = structuredClone(before);
      const changed = report.cases[0]!.report!;
      if (field === 'passRate' || field === 'criticalViolations') changed[field] += delta;
      else changed.metrics[field] = changed.metrics[field]! + delta;
      const boundary = { ...checks, [rule]: Math.abs(delta) };
      const atBoundary = await compareBaseline(dir, 'test', report, boundary);
      expect(atBoundary[0]!.rules!.find((r) => r.rule === rule)!.status).toBe('pass');
      const result = await compareBaseline(dir, 'test', report, checks);
      expect(result[0]!.rules!.filter((r) => r.status === 'fail').map((r) => r.rule)).toEqual([rule]);
      expect(result[1]!.rules!.every((r) => r.status === 'pass')).toBe(true);
    }
    const decimalBoundary = structuredClone(before);
    decimalBoundary.cases[0]!.report!.passRate = 0.7;
    const decimalResult = await compareBaseline(dir, 'test', decimalBoundary, { minSamples: 2, maxPassRateDrop: 0.3 });
    expect(decimalResult[0]!.rules![0]!.status).toBe('pass');
    const report = structuredClone(before);
    report.cases[0]!.report!.configHash = 'changed';
    const agentOnly = await compareBaseline(dir, 'test', report, checks);
    applyBaselineChecks(report, agentOnly);
    expect(report.exitCode).toBe(0);
    expect(terminal(report)).toContain('WARNING');
    expect(JSON.parse(JSON.stringify(report)).comparison[0].rules[0].status).toBe('pass');
    const savedPath = join(dir, 'baselines', 'test.json');
    const saved = JSON.parse(await readFile(savedPath, 'utf8'));
    saved.cases[0].evaluators = ['different'];
    await writeFile(savedPath, JSON.stringify(saved));
    const changed = await compareBaseline(dir, 'test', report, checks);
    applyBaselineChecks(report, changed);
    expect(report.exitCode).toBe(3);
    expect(terminal(report)).toContain('evaluator_changed');
    expect(JSON.parse(JSON.stringify(report)).comparison[0].rules[0]).toMatchObject({
      status: 'inconclusive',
      reason: 'evaluator_changed',
    });
    report.cases[0]!.report!.metrics.cost! += 1;
    applyBaselineChecks(report, await compareBaseline(dir, 'test', report, checks));
    expect(report.exitCode).toBe(1);
    expect(terminal(report)).toContain('FAIL maxCostIncrease');
    report.exitCode = 2;
    applyBaselineChecks(report, await compareBaseline(dir, 'test', report, checks));
    expect(report.exitCode).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('baselines round-trip, leave state out, and refuse other formats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'baseline-format-'));
  const runOf = async (state: string): Promise<RunReport> => {
    const trial = await runTrials(
      async (env) =>
        void env.records.push(await runAgent(() => 'ok', { input: 'go', state: () => ({ order: state }) })),
      { trials: 2 },
    );
    return {
      version: 2,
      errors: [],
      exitCode: 0,
      cases: [
        {
          id: 'a',
          name: 'a',
          location: 'x',
          verdict: 'pass',
          message: '',
          report: { ...trial, fixtureHash: 'f', configHash: 'c', testId: 'a' },
        },
      ],
    };
  };
  try {
    const path = await saveBaseline(dir, 'main', await runOf('paid'));
    const saved = JSON.parse(await readFile(path, 'utf8'));
    expect(saved.version).toBe(6);
    expect(JSON.stringify(saved)).not.toContain('state');
    const [compared] = await compareBaseline(dir, 'main', await runOf('refunded'));
    expect(compared).toMatchObject({
      state: 'matched',
      configChanged: false,
      agentChanged: false,
      evaluatorChanged: false,
    });
    for (const version of [1, 2, 3, 4, 5, 7]) {
      await writeFile(path, JSON.stringify({ ...saved, version }));
      await expect(compareBaseline(dir, 'main', await runOf('paid'))).rejects.toThrow(
        `Baseline main can't be used (${path}): it has format ${version}, and this version of Circuit reads format 6. ` +
          (version > 6 ? 'Upgrade Circuit.' : 'Save it again with --save-baseline and --update-baseline.'),
      );
    }
    await writeFile(path, JSON.stringify({ ...saved, extra: true }));
    await expect(compareBaseline(dir, 'main', await runOf('paid'))).rejects.toThrow(/extra/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('marks unknown, missing and incomplete evidence incomparable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coverage-'));
  try {
    const trial = await runTrials(() => {}, { trials: 2 });
    const row = {
      id: 'a',
      name: 'a',
      location: 'x',
      verdict: 'pass' as const,
      message: '',
      report: {
        ...trial,
        fixtureHash: 'fixture',
        configHash: 'config',
        testId: 'a',
      },
    };
    const run: RunReport = {
      version: 2,
      errors: [],
      exitCode: 0,
      cases: [row],
    };
    const checks = { minSamples: 2, maxPassRateDrop: 0, maxCostIncrease: 0 };
    await saveBaseline(dir, 'main', run);
    const unavailable = await compareBaseline(dir, 'main', run, checks);
    expect(unavailable[0]!.rules![1]).toMatchObject({
      reason: 'metric_unavailable',
      status: 'inconclusive',
    });
    const exposure = structuredClone(run);
    exposure.cases[0]!.report!.planned = 3;
    expect((await compareBaseline(dir, 'main', exposure, checks))[0]!.rules![1]!.reason).toBe('incomplete_samples');
    const noFixture = structuredClone(run);
    noFixture.cases[0]!.report!.fixtureHash = null;
    expect((await compareBaseline(dir, 'main', noFixture, checks))[0]!.rules![0]!.reason).toBe('fixture_unavailable');
    const incomplete = structuredClone(run);
    incomplete.cases[0]!.report!.trials.pop();
    expect((await compareBaseline(dir, 'main', incomplete, checks))[0]!.rules![0]!.reason).toBe('insufficient_samples');
    const missing = { ...run, cases: [{ ...row, id: 'new' }] };
    expect((await compareBaseline(dir, 'main', missing, checks)).map((c) => c.rules![0]!.reason)).toEqual([
      'missing',
      'added',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an entirely skipped run is not a successful check', () => {
  expect(exitCode(['skip', 'skip'])).toBe(2);
});
