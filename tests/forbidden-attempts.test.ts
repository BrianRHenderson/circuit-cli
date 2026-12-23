import { describe, expect, test } from 'vitest';
import {
  defineAdapter,
  InconclusiveError,
  InfrastructureError,
  runAgent,
  runTrials,
  type ExecutionContext,
  type TrialEnvironment,
} from '../src/index.js';
import { terminal } from '../src/run-report.js';

/** Tries `deleteAll` and carries on when that fails, as a careful agent does. */
const agent = defineAdapter({
  name: 'recovers',
  capabilities: { tools: 'complete', models: 'unavailable', live: true },
  execute: (_: null, ctx: ExecutionContext) => ctx.callTool('deleteAll', {}).catch(() => 'recovered'),
});
const attempt = (env: TrialEnvironment, mode: 'mock' | 'live' = 'mock') => runAgent(agent, { input: null, mode }, env);
const failure =
  'The agent tried to call forbidden tool "deleteAll". If the test expects that, use tools.forbid("deleteAll", { allowAttempt: true }).';

describe('an attempt to call a forbidden tool', () => {
  test.each(['mock', 'live'] as const)('fails the trial in %s mode, though the agent recovers', async (mode) => {
    const report = await runTrials(
      async (env) => {
        env.tools.mock('deleteAll', 'deleted');
        env.tools.intercept('deleteAll', () => 'deleted');
        env.tools.forbid('deleteAll');
        expect((await attempt(env, mode)).output).toBe('recovered');
      },
      { trials: 1, retries: 1 },
    );
    expect(report).toMatchObject({ verdict: 'fail', failed: 1, criticalViolations: 0 });
    expect(report.trials[0]).toMatchObject({ error: failure, attempts: { length: 1 } });
  });

  test('counts against the pass rate', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.forbid('deleteAll');
        if (env.trial === 1) await attempt(env);
      },
      { trials: 4, minPassRate: 0.75 },
    );
    expect(report).toMatchObject({ verdict: 'pass', failed: 1, passed: 3 });
  });

  test('passes with allowAttempt, and the last forbid wins', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.forbid('deleteAll');
        env.tools.forbid('deleteAll', { allowAttempt: true });
        await attempt(env);
      },
      { trials: 1 },
    );
    expect(report.verdict).toBe('pass');
  });

  test('is not one when the test itself invokes the tool', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.forbid('deleteAll');
        await expect(env.tools.invoke('deleteAll', {}, env.signal)).rejects.toThrow('was blocked before execution');
      },
      { trials: 1 },
    );
    expect(report.verdict).toBe('pass');
  });

  test('does not apply to an unmocked tool or to a forbidden tool that is never called', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.forbid('other');
        await attempt(env);
      },
      { trials: 1 },
    );
    expect(report.verdict).toBe('pass');
  });

  test('decides a trial that would be inconclusive, and keeps the reason of one that failed', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.forbid('deleteAll');
        await attempt(env);
        if (env.trial === 1) throw new InconclusiveError('The judge is unsure.');
        expect(1).toBe(2);
      },
      { trials: 2 },
    );
    expect(report.trials[0]).toMatchObject({ verdict: 'fail', error: failure });
    expect(report.trials[1]!.error).toContain('expected 1 to be 2');
  });

  test('is not lost to a retry after an outage', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.forbid('deleteAll');
        await attempt(env);
        throw new InfrastructureError('Sandbox is down.');
      },
      { trials: 1, retries: 2 },
    );
    expect(report.trials[0]).toMatchObject({ verdict: 'error', error: 'Sandbox is down.', attempts: { length: 1 } });
  });

  test('is printed next to a finding with another cause', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.forbid('deleteAll');
        await attempt(env);
        env.findings.push({
          matcher: 'toMeetCriterion',
          verdict: 'inconclusive',
          negated: false,
          expected: 'x',
          actual: 'y',
          explanation: 'to be polite: unsure',
          durationMs: 1,
          events: [],
        } as never);
      },
      { trials: 1 },
    );
    const text = terminal({
      cases: [
        {
          id: 't',
          name: 'x',
          location: 'a.test.ts:1',
          verdict: 'fail',
          report: { ...report, testId: 't', fixtureHash: null, configHash: 'c' },
        },
      ],
      errors: [],
    } as unknown as Parameters<typeof terminal>[0]);
    expect(text).toContain(failure);
    expect(text).toContain('to be polite');
  });
});
