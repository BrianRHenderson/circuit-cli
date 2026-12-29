import { execFile, spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile, utimes } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createEnvironment,
  createEvaluator,
  evaluate,
  ollamaEvaluator,
  openAIEvaluator,
  runAgent,
  type Adapter,
  type Evaluator,
  type ModelReply,
} from '../src/index.js';
import { costUnits } from '../src/cost-units.js';
import { junit } from '../src/run-report.js';
import { connectRunBudget, serveRunBudget } from '../src/run-budget-ipc.js';
import { BudgetBlockedError, hasRunBudgetLimits, RunBudgetCounter, type RunBudget } from '../src/run-budget.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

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
      await connectRunBudget(server.endpoint).start();
      expect(server.snapshot()).toMatchObject({ modelCalls: 1, cost: 0, blocked: 0 });
    } finally {
      await server.close();
    }
  });

  it('a late charge cannot consume the next watch run’s budget', async () => {
    const server = await serveRunBudget({ cost: 1 });
    try {
      const previous = connectRunBudget(server.endpoint);
      await previous.start();
      server.reset();
      await expect(previous.charge(1)).rejects.toThrow('Invalid run budget token');
      await connectRunBudget(server.endpoint).start();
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

  it.each([
    ['openai', { choices: [], usage: { total_tokens: 250 } }],
    ['anthropic', { content: null, usage: { input_tokens: 200, output_tokens: 50 } }],
  ] as const)('charges a malformed %s generation with usage but leaves an outage retryable', async (provider, body) => {
    const counter = new RunBudgetCounter({ cost: 1 });
    let calls = 0;
    const evaluator = createEvaluator({
      provider,
      model: 'm',
      apiKey: 'k',
      maxModelCallCost: 1,
      fetch: async () => {
        if (++calls === 1) return new Response(null, { status: 503 });
        return Response.json({ model: 'm', ...body });
      },
    });
    await expect(ask(evaluator, counter)).rejects.toThrow('HTTP 503');
    expect(counter.snapshot()).toMatchObject({ cost: 0, modelCalls: 1 });
    await expect(ask(evaluator, counter)).rejects.toMatchObject({ name: 'ZodError' });
    expect(counter.snapshot()).toMatchObject({ cost: 1, modelCalls: 2 });
    expect(await ask(evaluator, counter)).toMatchObject({ verdict: 'inconclusive' });
    expect(calls).toBe(2);
    expect(counter.snapshot().blocked).toBe(1);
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
  // The cross-file and watch tests run this CLI in the repo, where their fixtures are.
  let sandbox: CliSandbox;
  beforeAll(() => {
    sandbox = createCliSandbox('circuit-run-budget-');
  }, 60000);
  afterAll(() => sandbox?.remove());

  it('shares one allowance across the agent, judge and appeal', { timeout: 60000 }, () => {
    const { dir, cli } = sandbox;
    writeFileSync(
      join(dir, 'appeal.test.js'),
      `
      import { appendFileSync } from 'node:fs';
      import { test, expect, defineJudge, defineModelCall } from './dist/index.js';
      const judge = (model, verdict) => ({
        budgetAware: true,
        async evaluate(record, criterion, context) {
          return context.modelCall(async () => {
            appendFileSync('calls', model + '\\n');
            const value = {
              verdict, criterion: criterion.criterion, explanation: 'checked',
              evaluator: { provider: 'local', model },
              evidence: verdict === 'pass' ? [{ eventId: record.events.at(-1).id }] : [],
            };
            return { cost: 0, value };
          });
        },
      });
      const evaluator = defineJudge({
        name: 'check', evaluator: judge('first', 'inconclusive'), appeal: judge('appeal', 'pass'),
      });
      test('answer', { evaluator, artifacts: 'never' }, async ({ run, model }) => {
        model.respondWithText('ok');
        const record = await run(defineModelCall({ name: 'agent' }), { input: 'question' });
        await expect(record).toMeetCriterion('Answers');
      });
    `,
    );
    for (const cap of [2, 3]) {
      writeFileSync(join(dir, 'calls'), '');
      const config = {
        runBudget: { modelCalls: cap },
        redaction: { secrets: ['pass', 'inconclusive', 'skipped', 'overturned', 'budget'] },
      };
      writeFileSync(join(dir, 'circuit.config.mjs'), 'export default ' + JSON.stringify(config));
      const result = spawnSync(
        process.execPath,
        [cli, 'test', 'appeal.test.js', '--reporter', 'json', '--output', 'junit=run.xml'],
        { cwd: dir, encoding: 'utf8' },
      );
      const report = JSON.parse(result.stdout);
      const blocked = cap === 2;
      expect(result.status, result.stderr + result.stdout).toBe(blocked ? 3 : 0);
      expect(report.exitCode).toBe(result.status);
      expect(report.runBudget).toMatchObject({ modelCalls: cap, blocked: blocked ? 1 : 0 });
      expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe(blocked ? 'first\n' : 'first\nappeal\n');
      const finding = report.cases[0].report.trials[0].attempts[0].findings[0].evaluation;
      expect(finding).toMatchObject(
        blocked
          ? { verdict: 'inconclusive', evaluator: { model: 'first' }, appeal: { status: 'skipped', reason: 'budget' } }
          : { verdict: 'pass', appeal: { status: 'overturned', original: { verdict: 'inconclusive' } } },
      );
      expect(readFileSync(join(dir, 'run.xml'), 'utf8')).toContain(blocked ? 'skipped="1"' : 'skipped="0"');
    }
  });

  it('allows one call across two test files, and reports the refused one', async () => {
    const calls = join(sandbox.dir, 'once.txt');
    const { code, stdout } = await new Promise<{ code: unknown; stdout: string }>((done) =>
      execFile(
        process.execPath,
        [sandbox.cli, ...config],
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
    const calls = join(sandbox.dir, 'watch.txt');
    const child = spawn(process.execPath, [sandbox.cli, ...config, '--watch'], {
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
