import { describe, expect, test as unit, vi } from 'vitest';
import {
  createEnvironment,
  defineAdapter,
  resolveConfig,
  runAgent,
  runTrials,
  suiteTest,
  type ExecutionContext,
  type TrialEnvironment,
} from '../src/index.js';
import { terminal } from '../src/run-report.js';

/** Calls the model `models` times and `getOrder` `tools` times. */
const agent = defineAdapter({
  name: 'counts',
  capabilities: { tools: 'complete', models: 'complete', live: true },
  async execute({ models = 0, tools = 0 }: { models?: number; tools?: number }, ctx: ExecutionContext) {
    const replies: unknown[] = [];
    for (let i = 0; i < models; i++) replies.push(await ctx.callModel('question ' + i));
    for (let i = 0; i < tools; i++) replies.push(await ctx.callTool('getOrder', {}));
    return replies;
  },
});
function script({ model, tools }: TrialEnvironment) {
  model.respondWithText('one').respondWithText('two');
  tools.mock('getOrder', 'fallback').resolveOnce('first').rejectOnce(Error('second'));
  tools.mock('steady', () => 'any number of calls');
}

describe('unused scripted replies', () => {
  unit('are reported without changing the verdict', async () => {
    const report = await runTrials(
      async (env) => {
        script(env);
        await runAgent(agent, { input: { models: 1 } }, env);
      },
      { trials: 1 },
    );
    expect(report.verdict).toBe('pass');
    expect(report.trials[0]!.unusedScripts).toEqual({ modelReplies: 1, toolReplies: [{ name: 'getOrder', count: 2 }] });
  });

  unit('are absent when every one-time reply was used', async () => {
    const report = await runTrials(
      async (env) => {
        env.model.respondWithText('one');
        env.tools.mock('getOrder', 'fallback').resolveOnce('first');
        env.tools.mock('steady', 'never called');
        await runAgent(agent, { input: { models: 1, tools: 1 } }, env);
      },
      { trials: 1, strictScripts: true },
    );
    expect(report.verdict).toBe('pass');
    expect(report.trials[0]).not.toHaveProperty('unusedScripts');
  });

  unit('fail the trial under strictScripts, without a retry', async () => {
    const report = await runTrials(
      async (env) => {
        script(env);
        await runAgent(agent, { input: {} }, env);
      },
      { trials: 1, retries: 2, strictScripts: true },
    );
    expect(report.verdict).toBe('fail');
    expect(report.trials[0]!.attempts).toHaveLength(1);
    expect(report.trials[0]!.error).toContain('Scripted replies were not used: 2 model replies, 2 for tool getOrder.');
  });

  unit('do not hide why a trial failed', async () => {
    const report = await runTrials(
      async (env) => {
        script(env);
        expect(1).toBe(2);
      },
      { trials: 1, strictScripts: true },
    );
    expect(report.trials[0]!.error).toContain('expected 1 to be 2');
    expect(report.trials[0]!.unusedScripts?.modelReplies).toBe(2);
  });

  unit('are not reported for a live run, which never uses them', async () => {
    const report = await runTrials(
      async (env) => {
        script(env);
        env.model.connect(() => ({ result: { type: 'text', text: 'live' } }));
        await runAgent(agent, { input: { models: 1 }, mode: 'live' }, env);
      },
      { trials: 1, strictScripts: true },
    );
    expect(report.verdict).toBe('pass');
    expect(report.trials[0]).not.toHaveProperty('unusedScripts');
  });

  unit('are not reported for a live run that the trial limit cut off', async () => {
    const report = await runTrials(
      async (env) => {
        script(env);
        env.model.connect(() => new Promise<never>(() => {}));
        await runAgent(agent, { input: { models: 1 }, mode: 'live' }, env);
      },
      { trials: 1, timeout: 30 },
    );
    expect(report.trials[0]!.error).toContain('Trial timed out');
    expect(report.trials[0]).not.toHaveProperty('unusedScripts');
  });

  unit('print once per distinct set', async () => {
    const report = await runTrials(
      async (env) => {
        env.model.respondWithText('one').respondWithText('two');
        await runAgent(agent, { input: { models: env.trial === 3 ? 2 : 1 } }, env);
      },
      { trials: 3 },
    );
    const testReport = { ...report, testId: 't', fixtureHash: null, configHash: 'c' };
    const text = terminal({
      cases: [{ id: 't', name: 'stops early', location: 'a.test.ts:1', verdict: 'pass', report: testReport }],
      errors: [],
    } as unknown as Parameters<typeof terminal>[0]);
    expect(text).toContain('NOTE unused scripted replies in 2 of 3 trials: 1 model reply');
    expect(text.match(/NOTE/g)).toHaveLength(1);
  });
});

unit('strictScripts can be set in the project, a suite or a test', () => {
  expect(resolveConfig({}).strictScripts).toBeUndefined();
  expect(resolveConfig({ strictScripts: true }, { strictScripts: false }).strictScripts).toBe(false);
});
suiteTest({ strictScripts: true }).each([{ strict: 'reaches a Circuit test' }])(
  '$strict',
  async ({ strict }, { run, model }) => {
    model.respondWithText(strict);
    expect((await run(agent, { input: { models: 1 } })).output).toEqual([{ type: 'text', text: strict }]);
  },
);

describe('model.respond with a function', () => {
  unit('builds one reply from the input, with usage', async () => {
    const env = createEnvironment();
    const reply = vi.fn(async (input: unknown, signal: AbortSignal) => {
      signal.throwIfAborted();
      return { type: 'text', text: 'You asked: ' + input };
    });
    env.model.respond(reply, { tokens: 7 }).respondWithText('scripted');
    const record = await runAgent(agent, { input: { models: 2 } }, env);
    expect(record.output).toEqual([
      { type: 'text', text: 'You asked: question 0' },
      { type: 'text', text: 'scripted' },
    ]);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(record.events.find((e) => e.type === 'model.responded')?.usage).toEqual({ tokens: 7 });
  });

  unit('an invalid reply fails the call', async () => {
    const env = createEnvironment();
    env.model.respond((_input, _signal) => ({ type: 'text', text: '' }));
    await expect(runAgent(agent, { input: { models: 1 } }, env)).rejects.toThrow();
  });
});
