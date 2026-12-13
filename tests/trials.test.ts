import { test as unit, expect } from 'vitest';
import {
  test,
  runTrials,
  aggregate,
  InfrastructureError,
  InconclusiveError,
  resolveConfig,
  createEnvironment,
  defineAdapter,
  runAgent,
  loadDataset,
  dataset,
  ExecutionError,
} from '../src/index.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

unit('records failed setup, original errors, timeouts and cleanup failures', async () => {
  const cleaned: number[] = [];
  const report = await runTrials(
    async (env, trial) => {
      if (trial === 2) throw 'original';
      if (trial === 3) await new Promise(() => {});
    },
    {
      trials: 4,
      timeout: 30,
      setup(env) {
        env.onCleanup(() => {
          cleaned.push(env.trial);
        });
        if (env.trial === 2)
          env.onCleanup(() => {
            throw 'cleanup';
          });
        if (env.trial === 1) throw 'setup';
      },
    },
  );
  expect(cleaned).toEqual([1, 2, 3, 4]);
  expect(report).toMatchObject({ passed: 1, errors: 3, passRate: 0.25, verdict: 'error' });
  expect(report.trials[1]).toMatchObject({ error: 'original', cleanupErrors: ['cleanup'] });
  expect(report.trials[2]!.error).toMatch(/timed out/);
});
unit('limits concurrency, retries only infrastructure and retains the denominator', async () => {
  let count = 0,
    peak = 0,
    attempts = 0;
  const report = await runTrials(
    async (env, n) => {
      count++;
      peak = Math.max(peak, count);
      env.onCleanup(() => {
        count--;
      });
      await new Promise((r) => setTimeout(r, 5));
      if (n === 1 && attempts++ === 0) throw new InfrastructureError('unavailable');
      if (n === 2) expect(n).toBe(3);
      if (n === 3) throw new InconclusiveError('missing');
    },
    { trials: 4, minPassRate: 0.5, retries: 2, concurrency: 2 },
  );
  expect(peak).toBe(2);
  expect(report).toMatchObject({
    verdict: 'inconclusive',
    passRate: 0.5,
    failed: 1,
    passed: 2,
    inconclusive: 1,
  });
  expect(report.trials[0]!.attempts).toHaveLength(2);
  expect(report.trials[1]!.attempts).toHaveLength(1);
  expect(aggregate(report.trials, 5, 0.2)).toMatchObject({ missing: 1, passRate: 0.4, verdict: 'error' });
  const critical = await runTrials(
    async (env, n) => {
      if (n === 1) await env.critical(() => expect(false).toBe(true));
    },
    { trials: 2, minPassRate: 0.5 },
  );
  expect(critical).toMatchObject({ verdict: 'fail', criticalViolations: 1 });
});
unit('resolves layers and refuses weaker spending or dependency controls', () => {
  const result = resolveConfig(
    { timeout: 1, budget: { steps: 5 }, allowLive: false },
    { timeout: 2, budget: { cost: 2 } },
    { timeout: 3, budget: { steps: 8 }, allowLive: true },
    { timeout: 4 },
  );
  expect(result).toMatchObject({ timeout: 4, budget: { steps: 5, cost: 2 }, allowLive: false });
  expect(() => resolveConfig({ allowLive: false }, { mode: 'live' })).toThrow('disabled');
  expect(() => resolveConfig({ trials: 0 })).toThrow();
});
const modelAgent = defineAdapter<number, string>({
  name: 'steps',
  capabilities: { tools: 'unavailable', models: 'complete' },
  async execute(n, ctx) {
    for (let i = 0; i < n; i++) await ctx.callModel();
    return 'ok';
  },
});
unit('enforces budgets before dispatch, includes attempted calls and rejects unknown spend', async () => {
  for (const budget of [{ modelCalls: 1 }, { steps: 1 }, { cost: 1 }]) {
    const env = createEnvironment();
    env.model.respondWithText('first', { cost: 1, source: 'provider' }).respondWithText('second');
    await expect(runAgent(modelAgent, { input: 2, budget }, env)).rejects.toMatchObject({
      execution: { metrics: { modelCalls: 2 } },
    });
    expect((await env.model.invoke(null, new AbortController().signal, 'mock')).result).toMatchObject({
      text: 'second',
    });
  }
  const env = createEnvironment();
  env.model.respondWithText('unknown');
  await expect(runAgent(modelAgent, { input: 1, budget: { cost: 1 } }, env)).rejects.toThrow('unknown');
});
test(
  'threshold uses a fresh fixture for each trial',
  { trials: 3, minPassRate: 2 / 3, artifacts: 'never' },
  async ({ run, trial, trialId, tools, model }) => {
    model.respondWithText('test');
    const record = await run(modelAgent, { input: 1 });
    expect(record.trialId).toBe(trialId);
    expect(record.trial).toBe(trial);
    expect(trial).not.toBe(2);
  },
);
test.each([
  { id: 'one', value: 1 },
  { id: 'two', value: 2 },
])('uses fixtures for $id', async (row, { run }) => {
  const result = await run((n: number) => n + 1, { input: row.value });
  expect(result.output).toBe(row.value + 1);
});
unit('validates datasets and identifies a bad line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cases-'));
  try {
    const path = join(dir, 'bad.jsonl');
    await writeFile(path, '{"id":"a"}\n!bad');
    await expect(loadDataset(path)).rejects.toThrow('line 2');
    expect(() => dataset([{ id: 'a' }, { id: 'a' }])).toThrow('duplicate');
    expect(() =>
      dataset([{ id: 'b' }], {
        type: 'object',
        required: ['value'],
        properties: { value: { type: 'number' } },
      }),
    ).toThrow('Case b');
    expect(dataset([{ a: 1, b: 2 }])[0]?.id).toBe(dataset([{ b: 2, a: 1 }])[0]?.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
