import { describe, expect as vitestExpect, test as vitestTest } from 'vitest';
import {
  test,
  expect,
  defineAdapter,
  runAgent,
  createEnvironment,
  ExecutionError,
  BudgetLedger,
  InconclusiveError,
  runTrials,
  evaluate,
  saveExecution,
  loadExecution,
} from '../src/index.js';
import { classify } from '../src/trials.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('executions', () => {
  test('runs synchronous and asynchronous functions', async ({ run }) => {
    const one = await run((input: string) => `Hello ${input}`, { input: 'Alice' });
    const two = await run(async (input: number) => ({ value: input }), { input: 3 });
    expect(one.output).toBe('Hello Alice');
    expect(two.output).toEqual({ value: 3 });
    expect(one.status).toBe('completed');
    expect(Object.isFrozen(one.events)).toBe(true);
    expect(() => expect(one).not.toHaveCalledTool('delete')).toThrow(InconclusiveError);
    expect(() => expect(one).toHaveCalledTool('read')).toThrow(InconclusiveError);
  });
  vitestTest('captures thrown values and timeouts in execution errors', async () => {
    await vitestExpect(
      runAgent(
        () => {
          throw 'bad';
        },
        { input: null },
      ),
    ).rejects.toMatchObject({
      name: 'ExecutionError',
      execution: { status: 'failed', error: { message: 'bad' } },
    });
    try {
      await runAgent(() => new Promise(() => {}), { input: null, timeout: 10 });
      throw new Error('expected timeout');
    } catch (error) {
      vitestExpect(error).toBeInstanceOf(ExecutionError);
      vitestExpect((error as ExecutionError).execution.status).toBe('timed_out');
    }
  });
  vitestTest('preserves a failed record for invalid evidence and timeout options', async () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    for (const input of [circular, () => {}, Symbol('input'), new Date(), 1n, NaN, Infinity]) {
      let called = false;
      try {
        await runAgent(
          () => {
            called = true;
          },
          { input },
        );
        throw new Error('expected failure');
      } catch (error) {
        vitestExpect(error).toBeInstanceOf(ExecutionError);
        vitestExpect((error as ExecutionError).execution).toMatchObject({
          status: 'failed',
          inputAvailable: false,
          coverage: { output: 'unavailable' },
        });
        vitestExpect(called).toBe(false);
      }
    }
    for (const timeout of [0, -1, NaN, Infinity, 2_147_483_648]) {
      let called = false;
      await vitestExpect(
        runAgent(
          () => {
            called = true;
          },
          { input: null, timeout },
        ),
      ).rejects.toMatchObject({
        name: 'ExecutionError',
        execution: {
          status: 'failed',
          inputAvailable: true,
          error: { message: vitestExpect.stringContaining('Timeout') },
        },
      });
      vitestExpect(called).toBe(false);
    }
    await vitestExpect(runAgent(() => circular, { input: null })).rejects.toMatchObject({
      name: 'ExecutionError',
      execution: { status: 'failed', error: { message: vitestExpect.stringContaining('circular') } },
    });
    await vitestExpect(
      runAgent(
        () => {
          throw Object.create(null);
        },
        { input: null },
      ),
    ).rejects.toMatchObject({ execution: { error: { message: '[unprintable thrown value]' } } });
  });
  vitestTest('does not record events from an adapter that finishes after timeout', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const adapter = defineAdapter<null, string>({
      name: 'late',
      capabilities: { tools: 'complete', models: 'unavailable' },
      async execute(_input, context) {
        await gate;
        await context.callTool('late', {});
        return 'late';
      },
    });
    let execution: ExecutionError['execution'] | undefined;
    try {
      await runAgent(adapter, { input: null, timeout: 5 });
    } catch (error) {
      execution = (error as ExecutionError).execution;
    }
    vitestExpect(execution?.status).toBe('timed_out');
    const events = execution!.events;
    finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    vitestExpect(execution!.events).toEqual(events);
    vitestExpect(events.map((event) => event.type)).toEqual(['agent.started', 'agent.failed']);
  });
});
describe('controlled tools', () => {
  const agent = defineAdapter<string, string>({
    name: 'fake',
    capabilities: { tools: 'complete', models: 'complete' },
    async execute(input, ctx) {
      await ctx.callTool('read', { id: input });
      return (await ctx.callModel()).type;
    },
  });
  test('records request, completion, arguments, model and immutable evidence', async ({
    run,
    tools,
    model,
  }) => {
    tools.mock('read', { ok: true });
    model.respondWithText('done');
    const result = await run(agent, { input: '123' });
    expect(result).toHaveCalledToolWith('read', { id: '123' });
    expect(result).toHaveToolResult('read', { ok: true });
    expect(result).toHaveCalledToolWith('read', {});
    expect(result).toHaveToolResult('read', {});
    expect(result).toHaveModelCallsAtMost(1);
    expect(() => expect(result).toHaveModelCallsAtMost(1.5)).toThrow('Invalid modelCalls limit.');
    expect(result).toCompleteWithin(1e9 + 0.5);
    expect(result).toHaveNoToolErrors();
    expect(result.events.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
  test('blocks forbidden and unmocked tools before execution', async ({ run, tools }) => {
    tools.forbid('read', { allowAttempt: true });
    try {
      await run(agent, { input: 'x' });
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ExecutionError);
      const execution = (error as ExecutionError).execution;
      expect(execution.events.map((e) => e.type)).toContain('tool.blocked');
      expect(execution.events.map((e) => e.type)).not.toContain('tool.started');
    }
  });
  test('sequential mocks do not silently fall back', async ({ tools }) => {
    tools.mock('read').rejectOnce(new Error('offline')).resolveOnce({ ok: true });
    const signal = new AbortController().signal;
    await expect(tools.invoke('read', {}, signal)).rejects.toThrow('offline');
    await expect(tools.invoke('read', {}, signal)).resolves.toEqual({ ok: true });
    await expect(tools.invoke('read', {}, signal)).rejects.toThrow('No scripted response');
  });
});
describe('matcher coverage', () => {
  vitestTest('distinguishes observed violations from unknown exact counts', async () => {
    const env = createEnvironment();
    env.tools.mock('read', 'ok');
    const recorded = await runAgent(
      defineAdapter<null, void>({
        name: 'coverage',
        capabilities: { tools: 'complete', models: 'unavailable' },
        async execute(_input, ctx) {
          await ctx.callTool('read', {});
        },
      }),
      { input: null },
      env,
    );
    const withCoverage = (coverage: 'complete' | 'partial' | 'unavailable') => ({
      ...recorded,
      coverage: { ...recorded.coverage, tools: coverage },
    });
    for (const coverage of ['partial', 'unavailable'] as const) {
      const execution = withCoverage(coverage);
      for (const count of [1, 2]) {
        vitestExpect(() => expect(execution).toHaveCalledToolTimes('read', count)).toThrow(InconclusiveError);
        vitestExpect(() => expect(execution).not.toHaveCalledToolTimes('read', count)).toThrow(
          InconclusiveError,
        );
      }
      vitestExpect(() => expect(execution).toHaveCalledToolTimes('read', 0)).toThrow();
      expect(execution).not.toHaveCalledToolTimes('read', 0);
      expect(execution).toHaveCalledTool('read');
      vitestExpect(() => expect(execution).not.toHaveCalledTool('read')).toThrow();
      vitestExpect(() => expect(execution).not.toHaveCalledTool('missing')).toThrow(InconclusiveError);
      expect(execution).toHaveCalledToolWith('read', {});
      vitestExpect(() => expect(execution).not.toHaveCalledToolWith('read', {})).toThrow();
      vitestExpect(() => expect(execution).not.toHaveCalledToolWith('read', { missing: true })).toThrow(
        InconclusiveError,
      );
      expect(execution).toHaveCalledToolsInOrder(['read']);
      vitestExpect(() => expect(execution).not.toHaveCalledToolsInOrder(['read'])).toThrow();
      vitestExpect(() => expect(execution).not.toHaveCalledToolsInOrder(['missing'])).toThrow(
        InconclusiveError,
      );
      expect(execution).toHaveCompletedTool('read');
      vitestExpect(() => expect(execution).not.toHaveCompletedTool('read')).toThrow();
      vitestExpect(() => expect(execution).not.toHaveCompletedTool('missing')).toThrow(InconclusiveError);
      expect(execution).toHaveToolResult('read', 'ok');
      vitestExpect(() => expect(execution).not.toHaveToolResult('read', 'ok')).toThrow();
      vitestExpect(() => expect(execution).not.toHaveToolResult('read', 'missing')).toThrow(
        InconclusiveError,
      );
      vitestExpect(() => expect(execution).toHaveUsedOnlyTools(['read'])).toThrow(InconclusiveError);
      vitestExpect(() => expect(execution).toHaveNoToolErrors()).toThrow(InconclusiveError);
      vitestExpect(() => expect(execution).not.toHaveNoToolErrors()).toThrow(InconclusiveError);
      vitestExpect(() => expect(execution).toHaveUsedOnlyTools([])).toThrow();
      expect(execution).not.toHaveUsedOnlyTools([]);
    }
    const complete = withCoverage('complete');
    expect(complete).toHaveCalledToolTimes('read', 1);
    expect(complete).not.toHaveCalledToolTimes('read', 2);
    expect(complete).not.toHaveCalledTool('missing');
    vitestExpect(() => expect(complete).not.toHaveCalledToolTimes('read', 1)).toThrow();
    for (const count of [-1, 0.5, Infinity, NaN])
      vitestExpect(() => expect(complete).toHaveCalledToolTimes('read', count)).toThrow(
        'nonnegative safe integer',
      );
    const failed = {
      ...withCoverage('partial'),
      events: [...recorded.events, { ...recorded.events[1]!, type: 'tool.failed' as const }],
    };
    vitestExpect(() => expect(failed).toHaveNoToolErrors()).toThrow();
    expect(failed).not.toHaveNoToolErrors();
  });
});
describe('schema matching', () => {
  vitestTest('validates JSON Schema, validators, and predicates with useful failures', () => {
    const schema = {
      type: 'object',
      required: ['orders'],
      properties: {
        orders: {
          type: 'array',
          items: {
            type: 'object',
            required: ['amount'],
            properties: { amount: { type: 'number', minimum: 1 } },
          },
        },
      },
    };
    expect({ orders: [{ amount: 4, extra: true }] }).toMatchSchema(schema);
    expect({ orders: [{ amount: 0 }] }).not.toMatchSchema(schema);
    vitestExpect(() => expect({ orders: [{ amount: 0 }] }).toMatchSchema(schema)).toThrow('/orders/0/amount');
    vitestExpect(() => expect({ orders: [{ amount: 4 }] }).not.toMatchSchema(schema)).toThrow(
      'not to match schema',
    );
    expect(42).toMatchSchema((value: unknown) => typeof value === 'number');
    expect('x').toMatchSchema({
      safeParse: (value: unknown) => ({ success: typeof value === 'string', error: 'not a string' }),
    });
    expect(4).toMatchSchema({ validate: (value: unknown) => value === 4 });
    expect(null).toMatchSchema(true);
    expect(null).not.toMatchSchema(false);
    vitestExpect(() => expect('x').toMatchSchema({ type: 'unknown' })).toThrow();
    vitestExpect(() =>
      expect('x').toMatchSchema((() => 'yes') as unknown as (value: unknown) => boolean),
    ).toThrow('boolean');
  });
});
describe('reliability and evidence', () => {
  vitestTest('keeps independent trial outcomes and counts errors', async () => {
    const report = await runTrials(
      async (env, trial) => {
        if (trial === 1) env.tools.mock('only-first', 1);
        if (trial === 2) await env.tools.invoke('only-first', {}, new AbortController().signal);
      },
      { trials: 3, minPassRate: 0.5 },
    );
    vitestExpect(report).toMatchObject({ passed: 2, errors: 1, verdict: 'error', passRate: 2 / 3 });
  });
  vitestTest('redacts artifacts, validates versions, and evaluates recorded evidence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-'));
    try {
      const execution = await runAgent(
        (input: { password: string }) => ({ answer: 'yes', apiKey: input.password }),
        { input: { password: 'secret-value' } },
      );
      const path = join(dir, 'run.json');
      await saveExecution(execution, path);
      const replay = await loadExecution(path);
      vitestExpect(replay.input).toEqual({ password: '[REDACTED]' });
      const finding = await evaluate(replay, 'answer is yes', {
        async evaluate(evidence, criterion) {
          return {
            verdict: 'pass',
            criterion: criterion.criterion,
            explanation: 'Answer recorded',
            evidence: [{ eventId: evidence.events[1]!.id }],
            evaluator: { provider: 'fake', model: 'fake' },
          };
        },
      });
      vitestExpect(finding.verdict).toBe('pass');
      await vitestExpect(
        evaluate(replay, 'answer is yes', {
          async evaluate(_evidence, criterion) {
            return {
              verdict: 'pass',
              criterion: criterion.criterion,
              explanation: 'bad',
              evidence: [{ eventId: 'made-up' }],
              evaluator: { provider: 'fake', model: 'fake' },
            };
          },
        }),
      ).resolves.toMatchObject({ verdict: 'inconclusive', explanation: vitestExpect.stringContaining('nonexistent evidence') });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

vitestTest('validates budgets with the config schema', () => {
  vitestExpect(() => new BudgetLedger({ cost: 0.25, modelCalls: 2 })).not.toThrow();
  vitestExpect(() => new BudgetLedger({ modelCalls: 1.5 })).toThrow('Invalid budget');
  vitestExpect(() => new BudgetLedger({ cost: -1 })).toThrow('Invalid budget');
  vitestExpect(() => new BudgetLedger({ cost: Infinity })).toThrow('Invalid budget');
  vitestExpect(() => new BudgetLedger({ tokens: 1 } as never)).toThrow('Invalid budget');
});

vitestTest('classifies errors named JestExtendError as failures', () => {
  vitestExpect(classify(Object.assign(Error('x'), { name: 'JestExtendError' }))).toBe('fail');
  vitestExpect(classify(Error('x'))).toBe('error');
});

vitestTest('a blocked live tool names the fix, and says why its mock was not used', () => {
  const { tools } = createEnvironment();
  tools.mock('save', {});
  vitestExpect(tools.blockedReason('save', 'live')?.message).toBe(
    'Unconfigured live tool "save" was blocked. tools.mock applies only in mock mode. Add tools.intercept("save", handler).',
  );
  vitestExpect(tools.blockedReason('load', 'live')?.message).toBe(
    'Unconfigured live tool "load" was blocked. Add tools.intercept("load", handler).',
  );
  vitestExpect(tools.blockedReason('save')).toBeUndefined();
});
