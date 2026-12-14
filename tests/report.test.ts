import { test, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import {
  classifyTestOutcome,
  compareBaseline,
  exitCode,
  saveBaseline,
  type RunReport,
} from '../src/report.js';
import { runTrials, runAgent, defineAdapter, createEnvironment } from '../src/index.js';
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
      version: 1,
      errors: [],
      exitCode: 0,
      cases: [row, { ...row, id: 'b' }],
    };
    await saveBaseline(dir, 'v1', before);
    await expect(saveBaseline(dir, 'v1', before)).rejects.toThrow('EEXIST');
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
    steps: 2,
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
