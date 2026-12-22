import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createEnvironment,
  createEvaluator,
  defineConfig,
  evaluate,
  ollamaEvaluator,
  openAIEvaluator,
  runAgent,
  type Adapter,
  type Evaluator,
  type ModelReply,
} from '../src/index.js';
import { costUnits } from '../src/cost-units.js';
import { junit } from '../src/report.js';
import { connectRunBudget, serveRunBudget } from '../src/run-budget-ipc.js';
import { BudgetBlockedError, hasRunBudgetLimits, RunBudgetCounter, type RunBudget } from '../src/run-budget.js';

const repo = resolve(import.meta.dirname, '..');

it('rounds decimal amounts at the billionth without floating-point scaling', () => {
  expect(costUnits(1e-10, 'down')).toBe(0n);
  expect(costUnits(1e-10, 'up')).toBe(1n);
  expect(costUnits(0.000000001, 'up')).toBe(1n);
  expect(costUnits(0.1000000001, 'down')).toBe(100000000n);
  expect(costUnits(0.1000000001, 'up')).toBe(100000001n);
  expect(costUnits(3 * 0.1, 'nearest')).toBe(300000000n);
  expect(costUnits(4e-10, 'nearest')).toBe(0n);
  expect(costUnits(5e-10, 'nearest')).toBe(1n);
});

describe('the run budget counter', () => {
  it('refuses calls past the model-call limit, and counts only those that started', () => {
    const counter = new RunBudgetCounter({ modelCalls: 2 });
    counter.start();
    counter.start();
    for (let i = 0; i < 2; i++) expect(() => counter.start()).toThrow(BudgetBlockedError);
    expect(counter.snapshot()).toEqual({
      modelCalls: 2,
      cost: 0,
      limit: { modelCalls: 2 },
      blocked: 2,
      reason: 'runBudget.modelCalls 2 reached.',
    });
  });

  it('lets running calls pass the cost limit, then refuses the next one', () => {
    const counter = new RunBudgetCounter({ cost: 1 });
    counter.start();
    counter.start();
    counter.charge(0.75);
    counter.charge(0.75);
    expect(() => counter.start()).toThrow('runBudget.cost 1 reached: 1.5 spent.');
    expect(counter.snapshot()).toMatchObject({ modelCalls: 2, cost: 1.5, blocked: 1 });
  });

  it('stops under a cost limit once a call reports no cost', () => {
    const limited = new RunBudgetCounter({ cost: 1 });
    limited.start();
    limited.charge();
    expect(() => limited.start()).toThrow(/runBudget\.cost 1 can't be checked: a model call reported no cost/);
    expect(limited.snapshot().cost).toBeNull();
    const callsOnly = new RunBudgetCounter({ modelCalls: 2 });
    callsOnly.start();
    callsOnly.charge();
    expect(() => callsOnly.start()).not.toThrow();
  });

  it('is needed only when a limit is set', () => {
    expect(hasRunBudgetLimits({})).toBe(false);
    expect(hasRunBudgetLimits({ cost: 0 })).toBe(true);
    expect(hasRunBudgetLimits({ modelCalls: 0 })).toBe(true);
  });

  it('refuses the removed settings', () => {
    for (const removed of [{ enforcement: 'soft' }, { agent: { cost: 1 } }, { evaluator: { modelCalls: 1 } }])
      expect(() => defineConfig({ runBudget: removed as never })).toThrow(new RegExp(Object.keys(removed)[0]!));
  });
});

describe('workers', () => {
  it('share one count over local connections', async () => {
    const server = await serveRunBudget({ modelCalls: 5, cost: 10 });
    try {
      const workers = [connectRunBudget(server.endpoint), connectRunBudget(server.endpoint)];
      const started = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => workers[i % 2]!.start()));
      expect(started.filter(({ status }) => status === 'fulfilled')).toHaveLength(5);
      const refused = started.filter((result) => result.status === 'rejected');
      expect(refused.every(({ reason }) => reason instanceof BudgetBlockedError)).toBe(true);
      await Promise.all(workers.map((worker) => worker.charge(0.1)));
      expect(server.snapshot()).toMatchObject({ modelCalls: 5, cost: 0.2, blocked: 15 });
      server.reset();
      await workers[0]!.start();
      expect(server.snapshot()).toMatchObject({ modelCalls: 1, cost: 0, blocked: 0 });
    } finally {
      await server.close();
    }
  });

  it('get an error, not a refusal, for a bad token or cost', async () => {
    const server = await serveRunBudget({ cost: 1 });
    try {
      const stranger = await Promise.resolve(connectRunBudget({ ...server.endpoint, token: 'x' }).start()).catch(
        (e: unknown) => e,
      );
      expect(stranger).toMatchObject({ message: 'Invalid run budget token' });
      expect(stranger).not.toBeInstanceOf(BudgetBlockedError);
      for (const cost of [-1, NaN])
        await expect(connectRunBudget(server.endpoint).charge(cost)).rejects.toThrow(/cost/);
      expect(server.snapshot()).toMatchObject({ modelCalls: 0, cost: 0 });
    } finally {
      await server.close();
    }
  });

  it('cannot start a call when the budget is gone or its answer is lost', async () => {
    const server = await serveRunBudget({ cost: 1 });
    await server.close();
    await expect(connectRunBudget(server.endpoint).start()).rejects.toThrow(/^Lost the run budget: /);
    const silent = createServer((socket) => socket.once('data', () => socket.destroy()));
    await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
    try {
      const { port } = silent.address() as { port: number };
      await expect(connectRunBudget({ port, token: 'x' }).start()).rejects.toThrow('Lost the run budget: ');
    } finally {
      silent.close();
    }
  });
});

describe('an agent under a run budget', () => {
  const agent = (calls: Array<() => Promise<ModelReply>>, maxModelCallCost?: number): Adapter<null, string> => ({
    name: 'spender',
    capabilities: { tools: 'unavailable', models: 'complete', live: true },
    maxModelCallCost,
    async execute(_, context) {
      for (const call of calls) await context.callModel(null, call).catch(() => {});
      return 'done';
    },
  });
  const reply = (cost?: number) => async (): Promise<ModelReply> => ({
    result: { type: 'text', text: 'ok' },
    usage: cost === undefined ? {} : { cost, source: 'provider' },
  });
  const run = (adapter: Adapter<null, string>, runBudget: RunBudget) =>
    runAgent(adapter, { input: null, mode: 'live' }, { ...createEnvironment(), runBudget });

  it('ends with a harness error when a call is refused, even if the agent catches it', async () => {
    const counter = new RunBudgetCounter({ modelCalls: 1 });
    await expect(run(agent([reply(0), reply(0)]), counter)).rejects.toMatchObject({
      message: expect.stringContaining('runBudget.modelCalls 1 reached.'),
      origin: 'harness',
    });
    expect(counter.snapshot()).toMatchObject({ modelCalls: 1, blocked: 1 });
  });

  it('counts the reported cost, else the declared maximum, and nothing for a failed call', async () => {
    const counter = new RunBudgetCounter({ cost: 10 });
    const failed = async () => {
      throw Error('provider down');
    };
    await run(agent([reply(0.25), reply(), failed], 0.5), counter);
    expect(counter.snapshot()).toMatchObject({ modelCalls: 3, cost: 0.75 });
  });

  it('takes an unusable maximum for an unknown cost', async () => {
    for (const maximum of [NaN, Infinity, -1]) {
      const counter = new RunBudgetCounter({ cost: 10 });
      await run(agent([reply()], maximum), counter);
      expect(counter.snapshot().cost).toBeNull();
      expect(() => counter.start()).toThrow(/reported no cost/);
      const callsOnly = new RunBudgetCounter({ modelCalls: 10 });
      await run(agent([reply(), reply()], maximum), callsOnly);
      expect(callsOnly.snapshot().modelCalls).toBe(2);
    }
  });

  it('spends nothing on a scripted reply, unless it has a cost', async () => {
    const counter = new RunBudgetCounter({ cost: 1 });
    const env = { ...createEnvironment(), runBudget: counter };
    env.model.respond({ type: 'text', text: 'one' });
    env.model.respond({ type: 'text', text: 'two' }, { cost: 0.25, source: 'provider' });
    await runAgent(agent([reply(9), reply(9)], 0.5), { input: null }, env);
    expect(counter.snapshot()).toMatchObject({ modelCalls: 2, cost: 0.25 });
  });

  it('counts the cost of a reply that cannot be used', async () => {
    const counter = new RunBudgetCounter({ cost: 10 });
    const unusable = async () => ({ result: { type: 'nonsense' }, usage: { cost: 0.5, source: 'provider' } }) as never;
    await run(agent([unusable]), counter);
    expect(counter.snapshot()).toMatchObject({ modelCalls: 1, cost: 0.5 });
  });
});

describe('a judge under a run budget', () => {
  const judge = (calls: number, cost?: number, maximum?: number) => {
    const seen = { calls: 0 };
    const evaluator: Evaluator = {
      budgetAware: true,
      async evaluate(record, criterion, context) {
        for (let i = 0; i < calls; i++)
          try {
            await context!.modelCall(async () => {
              seen.calls++;
              return { value: null, cost };
            }, maximum);
          } catch {
            /* Evaluators can't hide a refused call. */
          }
        return {
          verdict: 'pass',
          criterion: criterion.criterion,
          explanation: 'ok',
          evidence: [{ eventId: record.events[0]!.id }],
          evaluator: { provider: 'test', model: 'test' },
        };
      },
    };
    return { evaluator, seen };
  };
  const ask = async (evaluator: Evaluator, budget: RunBudget) =>
    evaluate(await runAgent(() => 'done', { input: null }), 'quality', evaluator, undefined, { budget });

  it('is inconclusive when a call is refused, even if it hides that', async () => {
    const counter = new RunBudgetCounter({ modelCalls: 1 });
    const { evaluator, seen } = judge(2, 0);
    expect(await ask(evaluator, counter)).toMatchObject({
      verdict: 'inconclusive',
      explanation: 'runBudget.modelCalls 1 reached.',
    });
    expect(seen.calls).toBe(1);
  });

  it('counts the declared maximum of a call that reports no cost', async () => {
    const counter = new RunBudgetCounter({ cost: 10 });
    expect((await ask(judge(2, undefined, 0.5).evaluator, counter)).verdict).toBe('pass');
    expect((await ask(judge(1, 0.25, 0.5).evaluator, counter)).verdict).toBe('pass');
    expect(counter.snapshot()).toMatchObject({ modelCalls: 3, cost: 1.25 });
  });

  it('counts the declared maximum for the built-in judges, Ollama included', async () => {
    const fetch = async () =>
      Response.json({ model: 'm', choices: [{ message: { refusal: 'No.' }, finish_reason: 'stop' }] });
    const shared = { model: 'm', apiKey: 'k', maxModelCallCost: 0.5, fetch: fetch as typeof globalThis.fetch };
    const { apiKey: _, ...local } = shared;
    for (const evaluator of [
      openAIEvaluator(shared),
      ollamaEvaluator(local),
      createEvaluator({ provider: 'ollama', ...local }),
    ]) {
      const counter = new RunBudgetCounter({ cost: 1 });
      expect((await ask(evaluator, counter)).verdict).toBe('inconclusive');
      expect(counter.snapshot()).toMatchObject({ modelCalls: 1, cost: 0.5 });
    }
  });

  it('fails when the budget is lost, even if it hides that', async () => {
    const lost: RunBudget = {
      start: () => {},
      charge: () => {
        throw Error('Lost the run budget: gone');
      },
    };
    await expect(ask(judge(1, 0).evaluator, lost)).rejects.toThrow('Lost the run budget: gone');
  });
});

describe('circuit test', () => {
  const config = ['test', '--circuit-config', 'tests/run-budget-fixtures/config.ts'];
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'circuit-run-budget-'));
    await new Promise<void>((done, reject) =>
      execFile(
        process.execPath,
        [resolve(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'],
        { cwd: repo },
        (error, stdout) => (error ? reject(Error(stdout)) : done()),
      ),
    );
  }, 60000);
  afterAll(() => rm(directory, { recursive: true, force: true }));

  it('allows one call across two test files, and reports the refused one', async () => {
    const calls = join(directory, 'once.txt');
    const { code, stdout } = await new Promise<{ code: unknown; stdout: string }>((done) =>
      execFile(
        process.execPath,
        [resolve(repo, 'dist/cli.js'), ...config],
        { cwd: repo, env: { ...process.env, BUDGET_RACE_FILE: calls }, timeout: 20000, maxBuffer: 2_000_000 },
        (error, stdout) => done({ code: error?.code ?? 0, stdout }),
      ),
    );
    expect(code).toBe(2);
    const report = JSON.parse(stdout);
    expect(report.cases.map((c: { verdict: string }) => c.verdict).sort()).toEqual(['error', 'pass']);
    expect(report.runBudget).toEqual({
      modelCalls: 1,
      cost: 0,
      limit: { modelCalls: 1 },
      blocked: 1,
      reason: 'runBudget.modelCalls 1 reached.',
    });
    expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual(['call']);
  }, 30000);

  it('starts from zero for each run in watch mode', async () => {
    const calls = join(directory, 'watch.txt');
    const child = spawn(process.execPath, [resolve(repo, 'dist/cli.js'), ...config, '--watch'], {
      cwd: repo,
      env: { ...process.env, BUDGET_RACE_FILE: calls },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '',
      stage = 0;
    child.stderr.on('data', (part) => (stderr += part));
    child.stdout.on('data', (part) => {
      stdout += part;
      const reports = (stdout.match(/"runBudget":/g) ?? []).length;
      if (reports >= 1 && stage === 0) {
        stage = 1;
        void utimes(resolve(repo, 'tests/run-budget-fixtures/a.budget.ts'), new Date(), new Date());
      }
      if (reports >= 2 && stage === 1) {
        stage = 2;
        child.stdin.write('q\n');
      }
    });
    const code = await new Promise<number | null>((done, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(Error('Watch rerun timed out: ' + stderr));
      }, 20000);
      child.on('error', reject);
      child.on('exit', (exit) => {
        clearTimeout(timer);
        done(exit);
      });
    });
    expect(code).toBe(0);
    expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual(['call', 'call']);
  }, 30000);
});

it('is part of JUnit reports', () => {
  const runBudget = new RunBudgetCounter({ modelCalls: 1 }).snapshot();
  expect(junit({ version: 2, cases: [], errors: [], exitCode: 0, runBudget })).toContain(
    '&quot;limit&quot;:{&quot;modelCalls&quot;:1}',
  );
});
