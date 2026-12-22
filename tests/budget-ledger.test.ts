import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';
import { BudgetError, BudgetLedger, budgetSources, chargeAll } from '../src/budget-ledger.js';
import { createEnvironment, defineAdapter, InfrastructureError, runAgent, runTrials } from '../src/index.js';
import { classify } from '../src/trials.js';
import type { ExecutionContext, ExecutionError, ModelReply, TrialEnvironment } from '../src/index.js';

const reply = (cost?: number): ModelReply => ({
  result: { type: 'text', text: 'ok' },
  usage: cost === undefined ? {} : { cost, source: 'provider' },
});
const agent = (execute: (context: ExecutionContext) => Promise<unknown>, maxModelCallCost?: number) =>
  defineAdapter<null, unknown>({
    name: 'spender',
    capabilities: { tools: 'unavailable', models: 'complete', live: true },
    maxModelCallCost,
    execute: (_, context) => execute(context),
  });
const run = (adapter: ReturnType<typeof agent>, budget: object, env = createEnvironment(), timeout?: number) =>
  runAgent(adapter, { input: null, mode: 'live', budget, timeout }, env);
const failure = (work: Promise<unknown>) =>
  work.then(
    () => expect.unreachable('should have failed'),
    (error: unknown) => error as ExecutionError,
  );

/** A provider that notes how many of its calls overlap. */
function meter(cost: number | undefined, ms = 5) {
  let running = 0;
  const seen = { peak: 0, calls: 0 };
  const call = async () => {
    seen.calls++;
    seen.peak = Math.max(seen.peak, ++running);
    await new Promise((resolve) => setTimeout(resolve, ms));
    running--;
    return reply(cost);
  };
  return { call, seen };
}
const parallel = (count: number, call: () => Promise<ModelReply>) => async (context: ExecutionContext) => {
  await Promise.all(Array.from({ length: count }, () => context.callModel(null, call)));
};

describe('cost limits', () => {
  test('decimal costs add up exactly', async () => {
    const { call, seen } = meter(0.1, 0);
    const thrice = agent(async (context) => {
      for (let i = 0; i < 3; i++) await context.callModel(null, call);
    });
    expect((await run(thrice, { cost: 0.3 })).metrics.modelCalls).toBe(3);
    expect(seen.calls).toBe(3);
    const ledger = new BudgetLedger();
    for (let i = 0; i < 3; i++) ledger.charge(0.1);
    expect(ledger.cost).toBe(0.3);
  });

  test('floating-point noise in a reported cost does not pass the limit', () => {
    const ledger = new BudgetLedger({ cost: 0.3 });
    ledger.charge(3 * 0.1);
    expect(ledger.cost).toBe(0.3);
  });

  test('parallel calls without a declared maximum take turns', async () => {
    const { call, seen } = meter(0.01);
    await run(agent(parallel(3, call)), { cost: 100 });
    expect(seen).toEqual({ calls: 3, peak: 1 });
  });

  test('parallel calls overlap while their declared maximums fit', async () => {
    const all = meter(0.01);
    await run(agent(parallel(3, all.call), 1), { cost: 3 });
    expect(all.seen).toEqual({ calls: 3, peak: 3 });
    const some = meter(0.01);
    await run(agent(parallel(3, some.call), 1), { cost: 2 });
    expect(some.seen).toEqual({ calls: 3, peak: 2 });
  });

  test('a maximum above the limit does not stop a call that may still be cheap', async () => {
    const { call, seen } = meter(0.01);
    await run(agent(parallel(2, call), 5), { cost: 1 });
    expect(seen).toEqual({ calls: 2, peak: 1 });
  });

  test('calls without a cost limit are not held back', async () => {
    const { call, seen } = meter(undefined);
    await run(agent(parallel(3, call)), { modelCalls: 3 });
    expect(seen.peak).toBe(3);
  });

  test.each([Infinity, NaN, -1])('a maxModelCallCost of %s only fails a call under a cost limit', async (maximum) => {
    const { call, seen } = meter(0.01, 0);
    const invalid = agent(parallel(1, call), maximum);
    const env = { ...createEnvironment(), budgets: [new BudgetLedger()] };
    expect((await run(invalid, { modelCalls: 1 }, env)).status).toBe('completed');
    const error = await failure(run(invalid, { cost: 1 }));
    expect(error.message).toBe(`Agent failed: Invalid maxModelCallCost: ${maximum}. Use zero or a positive number.`);
    expect(seen.calls).toBe(1);
  });

  test('calls that waited are refused once the limit is reached', async () => {
    const { call, seen } = meter(1);
    const error = await failure(run(agent(parallel(3, call)), { cost: 1 }));
    expect(error).toMatchObject({ origin: 'budget', message: 'Agent failed: budget.cost 1 reached: 1 spent.' });
    expect(seen.calls).toBe(1);
  });

  test('executions that wait on a shared and an own ledger all finish', async () => {
    const shared = new BudgetLedger({ cost: 4 }, { name: 'testBudget' });
    const { call, seen } = meter(0.01);
    const env = () => ({ ...createEnvironment(), budgets: [shared] });
    // Maximums of 1 make calls wait on both: 12 for 4 places on the shared ledger, 3 for 1 on each own.
    const busy = agent(parallel(3, call), 1);
    const records = await Promise.all(Array.from({ length: 4 }, () => run(busy, { cost: 1.5 }, env(), 2000)));
    expect(records.map((record) => record.status)).toEqual(Array(4).fill('completed'));
    expect(seen.calls).toBe(12);
    expect(seen.peak).toBeGreaterThan(1);
    expect((await run(agent(parallel(1, call), 1), { cost: 1.5 }, env(), 2000)).status).toBe('completed');
  });

  test('a waiting call stops when the execution times out', async () => {
    let calls = 0;
    const hung = () => (calls++, new Promise<never>(() => {}));
    const error = await failure(run(agent(parallel(2, hung)), { cost: 1 }, undefined, 30));
    expect(error.execution.status).toBe('timed_out');
    expect(calls).toBe(1);
  });
});

describe('failed calls', () => {
  const outageThenReply = () => {
    let first = true;
    return async () => {
      if (first) {
        first = false;
        throw new InfrastructureError('provider down');
      }
      return reply(0.5);
    };
  };

  test('an outage leaves room for the retry', async () => {
    const ledger = new BudgetLedger({ cost: 100 }, { name: 'testBudget' });
    const call = outageThenReply();
    const report = await runTrials(
      async (env: TrialEnvironment) => {
        env.budgets = [ledger];
        await run(
          agent(async (context) => context.callModel(null, call)),
          {},
          env,
        );
      },
      { trials: 1, retries: 1 },
    );
    expect(report.verdict).toBe('pass');
    expect(ledger.cost).toBe(0.5);
  });

  test('an agent can try again after a failed call', async () => {
    const call = outageThenReply();
    const stubborn = agent(async (context) => {
      await context.callModel(null, call).catch(() => {});
      return (await context.callModel(null, call)).type;
    });
    expect((await run(stubborn, { cost: 1 })).output).toBe('text');
  });

  test('a cost reported with an unusable reply still counts', async () => {
    const env = { ...createEnvironment(), budgets: [new BudgetLedger({ cost: 1 }, { name: 'testBudget' })] };
    const broken = async () => ({ result: { type: 'nonsense' }, usage: { cost: 0.4, source: 'provider' } }) as never;
    await failure(
      run(
        agent(async (context) => context.callModel(null, broken)),
        {},
        env,
      ),
    );
    expect(env.budgets[0]!.cost).toBe(0.4);
  });

  const unusable = async () => ({ result: { type: 'nonsense' }, usage: { cost: 5, source: 'provider' } }) as never;

  test('a failed call that passed the limit fails a run whose agent caught its error', async () => {
    const forgiving = agent(async (context) => context.callModel(null, unusable).catch(() => 'fine'));
    const error = await failure(run(forgiving, { cost: 1 }));
    expect(error).toMatchObject({ origin: 'budget', message: 'Agent failed: budget.cost 1 exceeded: 5 spent.' });
  });

  test('a failed call that passed the limit keeps its own error when it ends the run', async () => {
    const outage = async () => {
      throw new InfrastructureError('provider down');
    };
    const paidThenDown = agent(async (context) => {
      await context.callModel(null, unusable).catch(() => {});
      await outage();
    });
    expect(await failure(run(paidThenDown, { cost: 1 }))).toMatchObject({
      origin: 'infrastructure',
      message: 'Agent failed: provider down',
    });
    const direct = agent(async (context) => context.callModel(null, unusable));
    expect((await failure(run(direct, { cost: 1 }))).origin).toBe('agent');
  });

  test('a provider that ignores a timeout does not hold up the next execution', async () => {
    const env = { ...createEnvironment(), budgets: [new BudgetLedger({ cost: 1 })] };
    const hung = agent(async (context) => context.callModel(null, () => new Promise<never>(() => {})));
    expect((await failure(run(hung, {}, env, 20))).execution.status).toBe('timed_out');
    const next = agent(async (context) => context.callModel(null, async () => reply(0.1)));
    expect((await run(next, {}, env, 2000)).status).toBe('completed');
  });

  test('a late reply from a call that timed out still counts and stops later calls', async () => {
    const ledger = new BudgetLedger({ cost: 1 }, { name: 'testBudget' });
    const env = { ...createEnvironment(), budgets: [ledger] };
    let answer!: (value: ModelReply) => void;
    const late = () => new Promise<ModelReply>((resolve) => (answer = resolve));
    await failure(
      run(
        agent(async (context) => context.callModel(null, late)),
        {},
        env,
        20,
      ),
    );
    expect(ledger.cost).toBe(0);
    answer(reply(1.5));
    await expect.poll(() => ledger.cost).toBe(1.5);
    const next = agent(async (context) => context.callModel(null, async () => reply(0.1)));
    expect(await failure(run(next, {}, env))).toMatchObject({
      origin: 'budget',
      message: 'Agent failed: testBudget.cost 1 reached: 1.5 spent.',
    });
  });
});

describe('budget stops', () => {
  test.each([
    [{ modelCalls: 1 }, 0.1, 'budget.modelCalls 1 reached.'],
    [{ cost: 0.1 }, 0.1, 'budget.cost 0.1 reached: 0.1 spent.'],
    [{ cost: 0.1 }, 0.25, 'budget.cost 0.1 exceeded: 0.25 spent.'],
    [{ cost: 1 }, undefined, "budget.cost 1 can't be checked: a model call reported no cost, so spending is unknown."],
  ])('%o after a call that cost %s', async (budget, cost, message) => {
    const twice = agent(async (context) => {
      for (let i = 0; i < 2; i++) await context.callModel(null, async () => reply(cost)).catch(() => {});
    });
    const error = await failure(run(twice, budget));
    expect(error).toMatchObject({ origin: 'budget', message: 'Agent failed: ' + message });
    expect(classify(error)).toBe('fail');
  });

  test('every ledger keeps its count, and the first one that stops is reported', () => {
    const ledgers = [new BudgetLedger({ cost: 1 }, { name: 'testBudget' }), new BudgetLedger({ cost: 1 })];
    expect(() => chargeAll(ledgers, 2)).toThrow(new BudgetError('testBudget.cost 1 exceeded: 2 spent.'));
    expect(ledgers.map((ledger) => ledger.cost)).toEqual([2, 2]);
  });

  test('the lowest limit is named, and the first layer that sets it', () => {
    expect(
      budgetSources([
        ['project', { modelCalls: 8, cost: 1 }],
        ['suite', undefined],
        ['test', { modelCalls: 8, cost: 0.5 }],
        ['run', { modelCalls: 9 }],
      ]),
    ).toEqual({ modelCalls: 'project', cost: 'test' });
  });
});

describe('in a Circuit test', () => {
  let sandbox: CliSandbox;
  beforeAll(() => {
    sandbox = createCliSandbox('circuit-budgets-');
  }, 60_000);
  afterAll(() => sandbox?.remove());

  test('the message says where the limit was set', { timeout: 60_000 }, () => {
    writeFileSync(
      join(sandbox.dir, 'circuit.config.ts'),
      `export default { testBudget: { modelCalls: 2 }, budget: { cost: 5 } };`,
    );
    writeFileSync(
      join(sandbox.dir, 'budget.test.js'),
      `
      import { test, suiteTest, defineAdapter } from './dist/index.js';
      const caller = defineAdapter({ name: 'caller', capabilities: { tools: 'unavailable', models: 'complete' },
        async execute(count, context) { for (let i = 0; i < count; i++) await context.callModel(); } });
      const script = (model, count) => { for (let i = 0; i < count; i++) model.respondWithText('ok', { cost: 1, source: 'provider' }); };
      const twice = async ({ run, model }) => { script(model, 4); await run(caller, { input: 2 }); await run(caller, { input: 1 }); };
      test('project', twice);
      suiteTest({ testBudget: { modelCalls: 1 } })('suite', twice);
      test('test', { budget: { cost: 1 } }, twice);
      test('run', async ({ run, model }) => { script(model, 4); await run(caller, { input: 2, budget: { modelCalls: 1 } }); });
    `,
    );
    spawnSync(
      process.execPath,
      [sandbox.cli, 'test', 'budget.test.js', '--reporter', 'json', '--outputFile', 'report.json'],
      {
        cwd: sandbox.dir,
        encoding: 'utf8',
      },
    );
    const report = JSON.parse(readFileSync(join(sandbox.dir, 'report.json'), 'utf8'));
    const errors = Object.fromEntries(
      report.cases.map((item: { name: string; report: { verdict: string; trials: { error: string }[] } }) => [
        item.name,
        [item.report.verdict, item.report.trials[0]!.error],
      ]),
    );
    expect(errors).toEqual({
      project: ['fail', 'Agent failed: testBudget.modelCalls 2 reached (set in the project config).'],
      suite: ['fail', 'Agent failed: testBudget.modelCalls 1 reached (set in suiteTest).'],
      test: ['fail', "Agent failed: budget.cost 1 reached (set in the test's options): 1 spent."],
      run: ['fail', "Agent failed: budget.modelCalls 1 reached (set in run's options)."],
    });
  });
});
