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
import { exitCode, terminal, type RunReport } from '../src/run-report.js';

unit.each([
  [{ answer: 'private sibling', metadata: undefined }, '$.metadata', 'undefined'],
  [{ score: NaN }, '$.score', 'non-finite number'],
  [{ score: Infinity }, '$.score', 'non-finite number'],
] as const)('reports invalid evidence separately at %j', async (output, path, reason) => {
  const report = await runTrials(
    async () => {
      await runAgent(async () => output, { input: null });
    },
    { trials: 1, retries: 2 },
  );
  expect(report).toMatchObject({
    verdict: 'error',
    planned: 1,
    errors: 1,
    failed: 0,
    conclusiveSuccessInterval: null,
  });
  expect(report.trials[0]!.attempts).toHaveLength(1);
  const run: RunReport = {
    version: 2,
    errors: [],
    exitCode: exitCode([report.verdict]),
    cases: [
      {
        id: 'capture',
        name: 'capture',
        location: 'fixture',
        verdict: report.verdict,
        message: '',
        report: { ...report, testId: 'capture', fixtureHash: null, configHash: 'fixture' },
      },
    ],
  };
  expect(run.exitCode).toBe(2);
  const json = JSON.stringify(run);
  expect(JSON.parse(json).cases[0].report.trials[0].evidenceError).toMatchObject({
    code: 'EVIDENCE_SERIALIZATION',
    path,
    reason,
    hint: expect.stringContaining(reason === 'undefined' ? 'Omit' : 'finite'),
  });
  for (const text of [terminal(run), json]) {
    expect(text).toContain(path + ': ' + reason);
    expect(text).not.toContain('private sibling');
    expect(text).not.toContain('Agent failed');
  }
});

unit('counts a bare snapshot error without retrying', async () => {
  const report = await runTrials(
    async () => {
      snapshot({ score: -Infinity });
    },
    { trials: 1, retries: 1 },
  );
  expect(report.trials[0]).toMatchObject({
    verdict: 'error',
    evidenceError: { path: '$.score', reason: 'non-finite number' },
  });
  expect(report.trials[0]!.attempts).toHaveLength(1);
});

unit('calculates bounded 95% Wilson intervals and distinguishes empty samples', () => {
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
});

unit('reports one interval over conclusive trials, without counting retries twice', async () => {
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
  expect(report.conclusiveSuccessInterval).toMatchObject({
    method: 'wilson',
    confidence: 0.95,
    successes: 5,
    total: 10,
  });
  expect(report.conclusiveSuccessInterval!.lower).toBeCloseTo(0.237, 3);
  expect(report.conclusiveSuccessInterval!.upper).toBeCloseTo(0.763, 3);
  const run: RunReport = {
    version: 2,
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
  const line = '95% CI 23.7% to 76.3% (5 of 10 conclusive trials)';
  expect(terminal(run, { verbose: true })).toContain(line);
  const compact = terminal(run);
  expect(compact).toContain('5/12 passed (41.7%), 5 failed, 1 inconclusive, 1 trial never ran');
  expect(compact).toContain(line);
  expect(compact.match(/95% CI/g)).toHaveLength(1);
  const json = JSON.parse(JSON.stringify(run));
  expect(json.cases[0].report).not.toHaveProperty('recordedSuccessInterval');
  expect(json.cases[0].report.conclusiveSuccessInterval).toEqual(report.conclusiveSuccessInterval);
  const missing = aggregate([], 12);
  expect(missing).toMatchObject({
    passRate: 0,
    missing: 12,
    verdict: 'error',
    conclusiveSuccessInterval: null,
  });
  run.cases[0]!.report = {
    ...missing,
    testId: 'mixed',
    fixtureHash: null,
    configHash: 'fixture',
  };
  expect(terminal(run, { verbose: true })).not.toContain('95% CI');
  expect(JSON.parse(JSON.stringify(run)).cases[0].report.conclusiveSuccessInterval).toBeNull();
});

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
  async ({ run, trial, trialId, model }) => {
    model.respondWithText('test');
    const record = await run(modelAgent, { input: 1 });
    expect(record.trialId).toBe(trialId);
    expect(record.trial).toBe(trial);
    expect(trial).not.toBe(2);
  },
);
test.each([{ id: 'one', value: 1 }])('uses fixtures for $id', async (row, { run }) => {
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
  let setups = 0,
    finalized = 0;
  let cleaned = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const report = await runTrials(
    async (env, trial) => {
      started++;
      env.onCleanup(() => {
        cleaned++;
      });
      if (trial === 1) {
        await gate;
        throw new ConfigurationError('invalid adapter');
      }
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    {
      trials: 5,
      concurrency: 2,
      setup: () => {
        setups++;
      },
      finalize: () => {
        finalized++;
      },
    },
  );
  expect([setups, finalized]).toEqual([2, 2]);
  expect(started).toBe(2);
  expect(cleaned).toBe(2);
  expect(report.trials).toHaveLength(5);
  expect(report.trials.filter((trial) => trial.configurationError)).toHaveLength(4);
  expect(report.verdict).toBe('error');
});

unit('a configuration error during another trial’s cleanup stops its pending retry', async () => {
  let cleaning!: () => void, blocked!: () => void;
  const cleanupStarted = new Promise<void>((resolve) => {
    cleaning = resolve;
  });
  const configurationFailed = new Promise<void>((resolve) => {
    blocked = resolve;
  });
  const started: number[] = [];
  const report = await runTrials(
    async (env, trial) => {
      started.push(trial);
      if (trial === 1) {
        env.onCleanup(() => {
          cleaning();
          return configurationFailed;
        });
        throw new InfrastructureError('outage');
      }
      await cleanupStarted;
      throw new ConfigurationError('invalid adapter');
    },
    {
      trials: 3,
      concurrency: 2,
      retries: 1,
      finalize(attempt) {
        if (attempt.configurationError) blocked();
      },
    },
  );
  expect(started).toEqual([1, 2]);
  expect(report).toMatchObject({ planned: 3, errors: 3, missing: 0 });
  expect(report.trials[0]!.attempts).toMatchObject([{ error: 'outage' }]);
});

unit('cancelling during finalization leaves no extra attempt for a retry', async () => {
  const controller = new AbortController();
  const report = await runTrials(
    () => {
      throw new InfrastructureError('outage');
    },
    {
      trials: 1,
      retries: 1,
      signal: controller.signal,
      finalize: () => controller.abort(),
    },
  );
  expect(report.trials[0]!.attempts).toMatchObject([{ error: 'outage' }]);
});

unit('leaves unstarted trials missing if cancellation follows a configuration error', async () => {
  const controller = new AbortController();
  const report = await runTrials(
    async () => {
      throw new ConfigurationError('invalid adapter');
    },
    { trials: 5, signal: controller.signal, finalize: () => controller.abort() },
  );
  expect(report).toMatchObject({ verdict: 'error', missing: 4, errors: 1 });
  expect(report.trials).toHaveLength(1);
});
