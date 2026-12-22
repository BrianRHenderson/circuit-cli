import { describe, expect, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox } from './support/cli-sandbox.js';
import { abortingCoordinator } from './support/aborting-coordinator.js';
import { evaluate, type Evaluator } from '../src/evaluation.js';
import { resolveConfig, runAgent, runTrials } from '../src/index.js';
import { InfrastructureError } from '../src/trials.js';
import { assertionScope, expect as circuitExpect } from '../src/matchers.js';
import { anthropicEvaluator, ollamaEvaluator, openAIEvaluator } from '../src/providers/index.js';
import { testLimit, trialLimit } from '../src/trial-limits.js';

const hang = () => new Promise<never>(() => {});
const record = () => runAgent(() => 'ok', { input: null });

describe('limits', () => {
  test('a trial gets five minutes, more when one execution may take longer, or what trialTimeout says', () => {
    expect(trialLimit(resolveConfig({}))).toBe(300_000);
    expect(trialLimit(resolveConfig({ timeout: 400_000 }))).toBe(400_500);
    expect(trialLimit(resolveConfig({ timeout: 400_000, trialTimeout: 100 }))).toBe(100);
    expect(trialLimit(resolveConfig({ timeout: 2_147_483_647 }))).toBe(2_147_483_647);
    expect(() => resolveConfig({ trialTimeout: 0 })).toThrow();
  });

  test('Vitest waits for every attempt and its cleanup', () => {
    const limit = (config: object) => testLimit(resolveConfig({ trialTimeout: 1000, ...config }));
    expect(limit({})).toBeGreaterThan(1000);
    expect(limit({ trials: 20 })).toBeGreaterThan(20 * 1000 + 20 * 500);
    expect(limit({ trials: 20, concurrency: 5 })).toBeLessThan(limit({ trials: 20 }));
    expect(limit({ trials: 2, retries: 2 })).toBe(limit({ trials: 6 }));
    expect(limit({ trials: 1_000_000, trialTimeout: 100_000 })).toBe(2_147_483_647);
  });
});

/** Runs one trial with a limit, the way a Circuit test does. */
const limited = (evaluator: Evaluator, timeout: number) =>
  runTrials(
    (env) =>
      assertionScope.run({ findings: env.findings, signal: env.signal, evaluator }, async () => {
        await circuitExpect(await record()).toMeetCriterion('is polite');
      }),
    { trials: 1, timeout },
  );

describe('judges stop with their trial', () => {
  test('the signal aborts, and later model calls are refused', async () => {
    const calls: string[] = [];
    let ended!: (error: unknown) => void;
    const second = new Promise((resolve) => (ended = resolve));
    const report = await limited(
      {
        async evaluate(_evidence, _criterion, context) {
          const { signal, modelCall } = context!;
          await new Promise((resolve) => signal!.addEventListener('abort', resolve, { once: true }));
          await modelCall(async () => ({ value: calls.push('late') })).catch(ended);
          return hang();
        },
      },
      50,
    );
    expect(report).toMatchObject({ verdict: 'error' });
    expect(report.trials[0]!.error).toBe('Trial timed out after 50 ms. Raise trialTimeout, or timeout if you call runTrials.');
    expect(await second).toMatchObject({ message: expect.stringContaining('Trial timed out') });
    expect(calls).toEqual([]);
  });

  test.each([
    ['openai', (fetch: typeof globalThis.fetch) => openAIEvaluator({ apiKey: 'k', model: 'm', fetch })],
    ['ollama', (fetch: typeof globalThis.fetch) => ollamaEvaluator({ model: 'm', fetch })],
    ['anthropic', (fetch: typeof globalThis.fetch) => anthropicEvaluator({ apiKey: 'k', model: 'm', fetch })],
  ])('the %s judge cancels its request', async (_, build) => {
    let cancelled!: (reason: unknown) => void;
    const reason = new Promise((resolve) => (cancelled = resolve));
    const evaluator = build(
      (_url, init) =>
        new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () => {
            cancelled(init!.signal!.reason);
            reject(init!.signal!.reason);
          });
        }),
    );
    expect((await limited(evaluator, 50)).verdict).toBe('error');
    expect(await reason).toMatchObject({ message: expect.stringContaining('Trial timed out') });
  });

  test('an evaluation that is already cancelled never reaches the judge', async () => {
    let asked = false;
    const judge: Evaluator = { evaluate: async () => ((asked = true), hang()) };
    const signal = AbortSignal.abort(Error('stopped'));
    await expect(evaluate(await record(), 'is polite', judge, undefined, { signal })).rejects.toThrow('stopped');
    expect(asked).toBe(false);
  });
});

test.each([
  ['reserve', 0],
  // A dispatched call can't be cancelled, so it stays counted and settles at no cost.
  ['dispatch', 1],
] as const)('a trial that ends during the %s step sends nothing and holds no budget', async (action, calls) => {
  const trial = new AbortController();
  const coordinator = await abortingCoordinator({ cost: 1 }, action, trial);
  try {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const judge = openAIEvaluator({ apiKey: 'k', model: 'm', maxModelCallCost: 0.5, fetch });
    const { endpoint, generation } = coordinator;
    const scope = { signal: trial.signal, budget: { endpoint, generation } };
    await expect(evaluate(await record(), 'is polite', judge, undefined, scope)).rejects.toThrow(/abort/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(coordinator.snapshot().evaluator).toMatchObject({ calls, pendingUnits: '0', spentUnits: '0', missingCosts: 0 });
  } finally {
    await coordinator.close();
  }
});

describe('a judge has its own limit', () => {
  const ask = async (fetch: typeof globalThis.fetch, signal?: AbortSignal) =>
    evaluate(await record(), 'is polite', openAIEvaluator({ apiKey: 'k', model: 'm', timeout: 20, fetch }), undefined, { signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
  const untilAborted = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

  test('the error names the limit and can be retried', async () => {
    const error = await ask((_url, init) => untilAborted(init!.signal!));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error).toMatchObject({ message: 'Model request timed out after 20 ms. Raise its timeout option.' });
  });

  test('the limit covers reading the reply', async () => {
    const error = await ask(async (_url, init) =>
      Object.assign(new Response(), { json: () => untilAborted(init!.signal!) }),
    );
    expect(error).toBeInstanceOf(InfrastructureError);
  });

  test("the caller's own timeout signal is not an outage", async () => {
    const error = await ask((_url, init) => untilAborted(init!.signal!), AbortSignal.timeout(1));
    expect(error).not.toBeInstanceOf(InfrastructureError);
    expect(error).toMatchObject({ name: 'TimeoutError' });
  });
});

test('several runs, a slow judge and hung trials in a Circuit test', { timeout: 60_000 }, () => {
  const sandbox = createCliSandbox('circuit-trial-limits-');
  try {
    writeFileSync(
      join(sandbox.dir, 'limits.test.js'),
      `
      import { appendFileSync } from 'node:fs';
      import { test, expect } from './dist/index.js';
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const judge = { async evaluate(evidence, { criterion }) {
        await wait(1700);
        return { criterion, verdict: 'pass', explanation: 'Fine.', evidence: [{ eventId: evidence.events.at(-1).id }],
          evaluator: { provider: 'local', model: 'slow' } };
      } };
      // Each run has 1000 ms to spare. Together they take 2400 ms, past timeout plus 500.
      test('many runs', { timeout: 1200 }, async ({ run }) => {
        for (let i = 0; i < 12; i++) await run(async () => { await wait(200); return 'ok'; }, { input: null });
      });
      test('slow judge', { timeout: 1000, evaluator: judge }, async ({ run }) => {
        await expect(await run(() => 'ok', { input: null })).toMeetCriterion('is polite');
      });
      test('hung trials', { trialTimeout: 100, trials: 3 }, async ({ onCleanup }) => {
        onCleanup(async () => { await wait(50); appendFileSync('cleaned', 'x'); });
        await new Promise(() => {});
      });
    `,
    );
    const result = spawnSync(
      process.execPath,
      [sandbox.cli, 'test', 'limits.test.js', '--reporter', 'json', '--outputFile', 'report.json'],
      { cwd: sandbox.dir, encoding: 'utf8' },
    );
    const report = JSON.parse(readFileSync(join(sandbox.dir, 'report.json'), 'utf8'));
    const byName = (name: string) =>
      report.cases.find((item: { name: string }) => item.name === name).report;
    expect(byName('many runs'), result.stderr).toMatchObject({ verdict: 'pass' });
    expect(byName('slow judge')).toMatchObject({ verdict: 'pass' });
    expect(byName('hung trials')).toMatchObject({ verdict: 'error', errors: 3 });
    expect(readFileSync(join(sandbox.dir, 'cleaned'), 'utf8')).toHaveLength(3);
  } finally {
    sandbox.remove();
  }
});
