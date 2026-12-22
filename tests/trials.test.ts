import { test as unit, expect } from 'vitest';
import {
  test,
  runTrials,
  InfrastructureError,
  ConfigurationError,
  InconclusiveError,
  resolveConfig,
  createEnvironment,
  defineAdapter,
  runAgent,
  loadDataset,
  dataset,
} from '../src/index.js';
import { snapshot } from '../src/records.js';
import { wilsonInterval, aggregate } from '../src/trials.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exitCode, terminal, type RunReport } from '../src/report.js';

unit.each([
  [{ answer: 'private sibling', metadata: undefined }, '$.metadata', 'undefined'],
  [{ score: NaN }, '$.score', 'non-finite number'],
  [{ score: Infinity }, '$.score', 'non-finite number'],
  [{ items: [{ secret: 'private sibling', tag: undefined }] }, '$.items.0.tag', 'undefined'],
] as const)('reports invalid evidence separately at %j', async (output, path, reason) => {
  const report = await runTrials(async () => {
    await runAgent(async () => output, { input: null });
  }, { trials: 1, retries: 2 });
  expect(report).toMatchObject({
    verdict: 'error', planned: 1, errors: 1, failed: 0, conclusiveSuccessInterval: null,
  });
  expect(report.trials[0]!.attempts).toHaveLength(1);
  const run: RunReport = {
    version: 1, errors: [], exitCode: exitCode([report.verdict]),
    cases: [{
      id: 'capture', name: 'capture', location: 'fixture', verdict: report.verdict, message: '',
      report: { ...report, testId: 'capture', fixtureHash: null, configHash: 'fixture' },
    }],
  };
  expect(run.exitCode).toBe(2);
  const json = JSON.stringify(run);
  expect(JSON.parse(json).cases[0].report.trials[0].evidenceError).toMatchObject({
    code: 'EVIDENCE_SERIALIZATION', path, reason, hint: expect.stringContaining(reason === 'undefined' ? 'Omit' : 'finite'),
  });
  for (const text of [terminal(run), json]) {
    expect(text).toContain(path + ': ' + reason);
    expect(text).not.toContain('private sibling');
    expect(text).not.toContain('Agent failed');
  }
});

unit('counts a bare snapshot error without retrying', async () => {
  const report = await runTrials(async () => {
    snapshot({ score: -Infinity });
  }, { trials: 1, retries: 1 });
  expect(report.trials[0]).toMatchObject({
    verdict: 'error', evidenceError: { path: '$.score', reason: 'non-finite number' },
  });
  expect(report.trials[0]!.attempts).toHaveLength(1);
});

unit('preserves evidence errors when recording adapter events', async () => {
  const agent = defineAdapter({
    name: 'observer',
    capabilities: { tools: 'unavailable', models: 'unavailable' },
    execute(_, ctx) {
      ctx.observe({ type: 'output', result: { count: 1n } });
      return 'ok';
    },
  });
  await expect(runAgent(agent, { input: null })).rejects.toMatchObject({
    origin: 'evidence',
    evidenceError: { path: '$.result.count', reason: 'bigint' },
  });
});

unit('a wrong JSON answer remains a behavioral failure', async () => {
  const report = await runTrials(async () => {
    const record = await runAgent(async () => ({ answer: 'wrong' }), { input: null });
    expect(record.output).toEqual({ answer: 'right' });
  }, { trials: 1 });
  expect(report).toMatchObject({ verdict: 'fail', failed: 1, errors: 0 });
});

unit(
  'calculates bounded 95% Wilson intervals and distinguishes empty samples',
  () => {
    const half = wilsonInterval(5, 10)!;
    expect(half).toMatchObject({
      method: 'wilson',
      confidence: 0.95,
      successes: 5,
      total: 10,
    });
    expect(half.lower).toBeCloseTo(0.237, 3);
    expect(half.upper).toBeCloseTo(0.763, 3);
    expect(wilsonInterval(0, 10)!.lower).toBe(0);
    expect(wilsonInterval(0, 10)!.upper).toBeCloseTo(0.278, 3);
    expect(wilsonInterval(10, 10)!.lower).toBeCloseTo(0.722, 3);
    expect(wilsonInterval(10, 10)!.upper).toBe(1);
    expect(wilsonInterval(0, 0)).toBeNull();
  },
);

unit(
  'reports recorded and conclusive intervals separately without counting retries twice',
  async () => {
    let firstAttempt = true;
    const completed = await runTrials(
      async (_env, trial) => {
        if (trial === 1 && firstAttempt) {
          firstAttempt = false;
          throw new InfrastructureError('retry');
        }
        if (trial > 5 && trial <= 10) expect(false).toBe(true);
        if (trial === 11) throw new InconclusiveError('unknown');
      },
      { trials: 11, retries: 1 },
    );
    const report = aggregate(completed.trials, 12, 0.4);
    expect(report).toMatchObject({
      passed: 5,
      failed: 5,
      inconclusive: 1,
      missing: 1,
      verdict: 'error',
      passRate: 5 / 12,
    });
    expect(report.trials[0]!.attempts).toHaveLength(2);
    expect(report.recordedSuccessInterval).toMatchObject({
      method: 'wilson',
      confidence: 0.95,
      successes: 5,
      total: 12,
    });
    expect(report.conclusiveSuccessInterval).toMatchObject({
      method: 'wilson',
      confidence: 0.95,
      successes: 5,
      total: 10,
    });
    expect(report.recordedSuccessInterval!.lower).toBeCloseTo(0.193, 3);
    expect(report.recordedSuccessInterval!.upper).toBeCloseTo(0.68, 3);
    expect(report.conclusiveSuccessInterval!.lower).toBeCloseTo(0.237, 3);
    expect(report.conclusiveSuccessInterval!.upper).toBeCloseTo(0.763, 3);
    const run: RunReport = {
      version: 1,
      errors: [],
      exitCode: 2,
      cases: [
        {
          id: 'mixed',
          name: 'mixed',
          location: 'fixture',
          verdict: 'error',
          message: '',
          report: {
            ...report,
            testId: 'mixed',
            fixtureHash: null,
            configHash: 'fixture',
          },
        },
      ],
    };
    const text = terminal(run, { verbose: true });
    expect(text).toContain(
      'Recorded success (5/12): 95% Wilson interval [19.3%, 68.0%]',
    );
    expect(text).toContain(
      'Conclusive success (5/10): 95% Wilson interval [23.7%, 76.3%]',
    );
    const compact = terminal(run);
    expect(compact).toContain('5/12 passed (41.7%), 5 failed, 1 inconclusive, 1 trial never ran');
    expect(compact).toContain('95% CI 23.7% to 76.3% (5 of 10 conclusive trials)');
    expect(compact).toContain(
      '95% CI 19.3% to 68.0% counting inconclusive, errored and missing trials as failures',
    );
    expect(compact).not.toContain('Wilson');
    const json = JSON.parse(JSON.stringify(run));
    expect(json.cases[0].report.recordedSuccessInterval).toEqual(
      report.recordedSuccessInterval,
    );
    expect(json.cases[0].report.conclusiveSuccessInterval).toEqual(
      report.conclusiveSuccessInterval,
    );
    const missing = aggregate([], 12);
    expect(missing).toMatchObject({
      passRate: 0,
      missing: 12,
      verdict: 'error',
      conclusiveSuccessInterval: null,
      recordedSuccessInterval: { successes: 0, total: 12, lower: 0 },
    });
    run.cases[0]!.report = {
      ...missing,
      testId: 'mixed',
      fixtureHash: null,
      configHash: 'fixture',
    };
    expect(terminal(run, { verbose: true })).toContain(
      'Conclusive success: unavailable (no trials in denominator)',
    );
    expect(
      JSON.parse(JSON.stringify(run)).cases[0].report.conclusiveSuccessInterval,
    ).toBeNull();
  },
);

unit(
  'critical violations still fail complete samples above the threshold',
  async () => {
    const report = await runTrials(
      async (env, trial) => {
        if (trial === 1) await env.critical(() => expect(false).toBe(true));
      },
      { trials: 10, minPassRate: 0.8 },
    );
    expect(report).toMatchObject({
      verdict: 'fail',
      passed: 9,
      missing: 0,
      criticalViolations: 1,
      passRate: 0.9,
    });
  },
);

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
    verdict: 'pass',
    passRate: 0.5,
    failed: 1,
    passed: 2,
    inconclusive: 1,
  });
  expect(report.trials[0]!.attempts).toHaveLength(2);
  expect(report.trials[1]!.attempts).toHaveLength(1);
  // One more pass is needed, and the undecided trial could be it.
  expect(aggregate(report.trials, 4, 0.75)).toMatchObject({ passRate: 0.5, verdict: 'inconclusive' });
  // Even that one wouldn't be enough.
  expect(aggregate(report.trials, 4, 0.8)).toMatchObject({ verdict: 'fail' });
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
    { timeout: 1, budget: { modelCalls: 5 }, allowLive: false },
    { timeout: 2, budget: { cost: 2 } },
    { timeout: 3, budget: { modelCalls: 8 }, allowLive: true },
    { timeout: 4 },
  );
  expect(result).toMatchObject({ timeout: 4, budget: { modelCalls: 5, cost: 2 }, allowLive: false });
  expect(() => resolveConfig({ allowLive: false }, { mode: 'live' })).toThrow('disabled');
  expect(() => resolveConfig({ trials: 0 })).toThrow();
});
const modelAgent = defineAdapter<number, string>({
  name: 'model-calls',
  capabilities: { tools: 'unavailable', models: 'complete' },
  async execute(n, ctx) {
    for (let i = 0; i < n; i++) await ctx.callModel();
    return 'ok';
  },
});
unit('enforces budgets before dispatch, includes attempted calls and rejects unknown spend', async () => {
  for (const budget of [{ modelCalls: 1 }, { cost: 1 }]) {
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

unit('stops scheduling after a configuration error and cleans up concurrent trials', async () => {
  let started = 0;
  let setups = 0, finalized = 0;
  let cleaned = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const report = await runTrials(async (env, trial) => {
    started++;
    env.onCleanup(() => { cleaned++; });
    if (trial === 1) {
      await gate;
      throw new ConfigurationError('invalid adapter');
    }
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }, { trials: 5, concurrency: 2, setup: () => { setups++; }, finalize: () => { finalized++; } });
  expect([setups, finalized]).toEqual([2, 2]);
  expect(started).toBe(2);
  expect(cleaned).toBe(2);
  expect(report.trials).toHaveLength(5);
  expect(report.trials.filter((trial) => trial.configurationError)).toHaveLength(4);
  expect(report.verdict).toBe('error');
});

unit('leaves unstarted trials missing if cancellation follows a configuration error', async () => {
  const controller = new AbortController();
  const report = await runTrials(async () => {
    throw new ConfigurationError('invalid adapter');
  }, { trials: 5, signal: controller.signal, finalize: () => controller.abort() });
  expect(report).toMatchObject({ verdict: 'error', missing: 4, errors: 1 });
  expect(report.trials).toHaveLength(1);
});
