import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, test, expect } from 'vitest';
import { z } from 'zod';
import { openai } from '@ai-sdk/openai';
import { MockLanguageModelV3 } from 'ai/test';
import { aiAgent } from '../src/ai.js';
import {
  createEnvironment,
  defineAdapter,
  runAgent,
  functionAdapter,
  ExecutionError,
  type Environment,
  type Adapter,
} from '../src/core.js';
import { validateExecution } from '../src/records.js';
import { checkAdapterConformance, type ConformanceFixtures } from '../src/testing.js';
import { fileURLToPath } from 'node:url';

function contract(
  name: string,
  build: (input: string, env: Environment, fail: boolean) => Adapter<string, string>,
  models: boolean,
) {
  describe(name, () => {
    test('isolates concurrent requests and reports capabilities and metadata', async () => {
      const runs = await Promise.all(
        ['alpha', 'beta'].map((input) => {
          const env = createEnvironment();
          return runAgent(build(input, env, false), { input, metadata: { application: 'test' } }, env);
        }),
      );
      expect(runs.map((r) => r.output)).toEqual(['alpha', 'beta']);
      expect(runs[0]!.trialId).not.toBe(runs[1]!.trialId);
      for (const run of runs) {
        expect(validateExecution(run).provenance.application).toBe('test');
        expect(run.coverage.models).toBe(models ? 'complete' : 'unavailable');
        expect(new Set(run.events.map((e) => e.id)).size).toBe(run.events.length);
        expect(run.events.filter((e) => e.type === 'model.requested')).toHaveLength(models ? 1 : 0);
        expect(run.events.filter((e) => e.type === 'agent.completed')).toHaveLength(1);
      }
    });
    test('preserves exceptions and respects cancellation', async () => {
      const env = createEnvironment(),
        agent = build('hello', env, true);
      await expect(runAgent(agent, { input: 'hello' }, env)).rejects.toMatchObject({
        execution: { status: 'failed', error: { message: expect.stringContaining('transient') } },
      });
      await expect(runAgent(agent, { input: 'hello', signal: AbortSignal.abort() }, env)).rejects.toMatchObject({
        execution: { status: 'cancelled' },
      });
    });
  });
}
contract(
  'function',
  (_i, _env, fail) =>
    functionAdapter((s: string) => {
      if (fail) throw Error('transient');
      return s;
    }),
  false,
);
contract(
  'AI SDK',
  (s, env, fail) => {
    if (fail) env.model.rejectOnce(Error('transient'));
    else env.model.respondWithText(s);
    return aiAgent();
  },
  true,
);
const tools = { read: z.object({ id: z.number() }) };
test('real ToolLoopAgent consumes scripted parallel calls with correlated requests', async () => {
  const env = createEnvironment();
  env.model
    .respondWithToolCalls([
      { name: 'read', input: { id: 1 } },
      { name: 'read', input: { id: 2 } },
    ])
    .respondWithText('done');
  env.tools.mock('read', async (input: unknown) => input);
  const execution = await runAgent(aiAgent({ tools }), { input: 'two' }, env);
  expect(execution.output).toBe('done');
  expect(execution.metrics).toMatchObject({ modelCalls: 2, toolCalls: 2 });
  expect(execution.events.filter((e) => e.type === 'tool.requested').map((e) => e.parentId)).toEqual(
    Array(2).fill(execution.events.find((e) => e.type === 'model.responded')!.id),
  );
});
test('blocks malformed responses, invalid calls, step overflow and interrupted streams', async () => {
  for (const script of [
    (env: Environment) => env.model.respondWithText(' '),
    (env: Environment) => env.model.respondWithToolCall('read', { id: 'bad' }),
    (env: Environment) => env.model.respondWithToolCall('unknown', {}),
    (env: Environment) => env.model.respondWithToolCall('read', { id: 1 }),
    (env: Environment) => env.model.respond({ bogus: true }),
    (env: Environment) =>
      env.model.stream(
        (function* () {
          yield 'start';
          throw Error('interrupted');
        })(),
      ),
    () => {},
  ]) {
    const env = createEnvironment();
    env.tools.mock('read', true);
    script(env);
    await expect(runAgent(aiAgent({ tools, maxSteps: 1 }), { input: 'x' }, env)).rejects.toBeInstanceOf(ExecutionError);
  }
});
test('requires explicit live mode and never falls through to connected services', async () => {
  let calls = 0;
  const agent = defineAdapter<string, string>({
    name: 'live',
    capabilities: { tools: 'complete', models: 'complete', live: true },
    async execute(input, ctx) {
      await ctx.callTool('real', input);
      return (await ctx.callModel()).type;
    },
  });
  const env = createEnvironment();
  env.tools.intercept('real', () => ++calls);
  env.model.connect(() => {
    calls++;
    return { result: { type: 'text', text: 'ok' } };
  });
  await expect(runAgent(agent, { input: 'x' }, env)).rejects.toThrow('blocked');
  expect(calls).toBe(0);
  expect((await runAgent(agent, { input: 'x', mode: 'live' }, env)).output).toBe('text');
  expect(calls).toBe(2);
  env.tools.forbid('real');
  await expect(runAgent(agent, { input: 'x', mode: 'live' }, env)).rejects.toThrow('Forbidden');
  expect(calls).toBe(2);
  await expect(runAgent(() => true, { input: 1, mode: 'live' })).rejects.toThrow('explicit live');
});
test('terminates an uncooperative child module', async () => {
  // The adapter that docs/guide/budgets.md shows for hard termination.
  const file = fileURLToPath(new URL('./worker.mjs', import.meta.url));
  const agent = defineAdapter<string, string>({
    name: 'child-process',
    capabilities: { tools: 'unavailable', models: 'unavailable', cancellation: true },
    async execute(input, { signal }) {
      const { stdout } = await promisify(execFile)(process.execPath, [file, input], { signal, killSignal: 'SIGKILL' });
      return stdout;
    },
  });
  expect((await runAgent(agent, { input: 'ok', timeout: 4000 })).output).toBe('ok');
  await expect(runAgent(agent, { input: 'hang', timeout: 150 })).rejects.toMatchObject({
    execution: { status: 'timed_out' },
  });
});
test('intercepts SDK provider calls, captures usage and preserves requested and reported model identities', async () => {
  let calls = 0;
  const model = new MockLanguageModelV3({
    modelId: 'requested',
    doGenerate: async (opts) => {
      calls++;
      expect(opts.abortSignal).toBeDefined();
      return {
        content: [{ type: 'text', text: 'from provider' }],
        finishReason: { unified: 'stop', raw: undefined },
        warnings: [],
        response: { modelId: 'provider-version' },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
      };
    },
  });
  const agent = aiAgent({
    model,
    tools,
    seed: 11,
    temperature: 0,
    instructions: 'system',
    pricing: { perMillionInput: 1, perMillionOutput: 2, reference: 'fixture' },
  });
  const env = createEnvironment();
  env.model.respondWithText('from script');
  expect((await runAgent(agent, { input: 'hello' }, env)).output).toBe('from script');
  expect(calls).toBe(0);
  const record = await runAgent(agent, { input: 'hello', mode: 'live' }, env);
  expect(calls).toBe(1);
  expect(record.output).toBe('from provider');
  expect(record.provenance).toMatchObject({
    requestedModel: 'requested',
    seed: 11,
    sampling: { temperature: 0 },
    promptHash: expect.any(String),
    toolDefinitions: { read: { type: 'object' } },
  });
  expect(record.metrics).toMatchObject({
    tokens: 30,
    inputTokens: 20,
    outputTokens: 10,
    cachedTokens: 0,
    reasoningTokens: 0,
    cost: 0.00004,
  });
  expect(record.events.find((e) => e.type === 'model.responded')?.usage).toMatchObject({
    model: 'provider-version',
    source: 'estimate',
    pricing: 'fixture',
  });
});
test.skipIf(!process.env.CIRCUIT_LIVE_MODEL)(
  'opt-in provider smoke test',
  async () => {
    const result = await runAgent(aiAgent({ model: openai(process.env.CIRCUIT_LIVE_MODEL!) }), {
      input: 'Reply with OK.',
      mode: 'live',
      timeout: 25000,
    });
    expect(result.metrics.tokens).toBeGreaterThan(0);
  },
  30000,
);

type ScenarioInput = 'cancel' | 'block' | 'parallel' | 'usage';
function conformanceFixtures(
  broken?: 'cancel' | 'block' | 'parallel' | 'usage',
): ConformanceFixtures<ScenarioInput, string> {
  const capabilities = {
    tools: 'complete',
    models: 'complete',
    usage: 'complete',
    cancellation: true,
    interceptTools: true,
  } as const;
  const createAdapter = () =>
    defineAdapter<ScenarioInput, string>({
      name: 'local',
      capabilities,
      async execute(input, ctx) {
        if (input === 'block') {
          if (broken === 'block') sideEffects++;
          await ctx.callTool('blocked', {});
        }
        if (input === 'parallel') {
          await Promise.all([ctx.callTool('parallel', 1), ctx.callTool('parallel', broken === 'parallel' ? 1 : 2)]);
        }
        if (input === 'usage') {
          if (broken === 'usage') return 'no model';
          await ctx.callModel('fixture');
        }
        if (input === 'cancel') {
          started();
          await new Promise<void>((resolve) => {
            release = resolve;
            if (broken !== 'cancel')
              ctx.signal.addEventListener(
                'abort',
                () => {
                  cleaned();
                  resolve();
                },
                { once: true },
              );
          });
        }
        return 'ok';
      },
    });
  let sideEffects = 0,
    started = () => {},
    cleaned = () => {},
    release = () => {};
  return {
    createAdapter,
    timeout: 100,
    cancellation: () => ({
      adapter: createAdapter(),
      input: 'cancel',
      started: new Promise<void>((resolve) => {
        started = resolve;
      }),
      cleaned: new Promise<void>((resolve) => {
        cleaned = resolve;
      }),
      cleanup: () => release(),
    }),
    blockedTool: () => ({
      adapter: createAdapter(),
      input: 'block',
      toolName: 'blocked',
      sideEffects: () => sideEffects,
    }),
    parallelTools: () => ({
      adapter: createAdapter(),
      input: 'parallel',
      toolName: 'parallel',
      first: 1,
      second: 2,
    }),
    modelUsage: () => ({ adapter: createAdapter(), input: 'usage' }),
  };
}
test('reusable conformance helper passes local probes and reports unsupported features', async () => {
  const results = await checkAdapterConformance(conformanceFixtures());
  expect(results.filter((r) => r.status === 'fail')).toEqual([]);
  expect(results.filter((r) => r.status === 'pass').map((r) => r.scenario)).toEqual([
    'cancellation',
    'blockedTool',
    'parallelTools',
    'modelUsage',
  ]);
  expect(results).toContainEqual(expect.objectContaining({ scenario: 'live', status: 'unsupported' }));
});
test.each([
  ['cancel', 'cancellation'],
  ['block', 'blockedTool'],
  ['parallel', 'parallelTools'],
  ['usage', 'modelUsage'],
] as const)('conformance detects broken %s behavior', async (broken, scenario) => {
  const results = await checkAdapterConformance(conformanceFixtures(broken));
  expect(results).toContainEqual(expect.objectContaining({ scenario, status: 'fail' }));
});
test('conformance rejects missing claimed fixtures and redacts thrown values', async () => {
  const fixtures = conformanceFixtures();
  delete fixtures.blockedTool;
  fixtures.modelUsage = () => {
    throw Error('private fixture secret');
  };
  const results = await checkAdapterConformance(fixtures);
  expect(results).toContainEqual(
    expect.objectContaining({
      scenario: 'blockedTool',
      status: 'fail',
      diagnostic: expect.stringContaining('fixture'),
    }),
  );
  expect(results).toContainEqual(expect.objectContaining({ scenario: 'modelUsage', status: 'fail' }));
  expect(JSON.stringify(results)).not.toContain('private fixture secret');
});
test('the model probe can script a reply for an adapter that parses it', async () => {
  const createAdapter = () =>
    defineAdapter({
      name: 'json',
      capabilities: { tools: 'unavailable', models: 'complete', usage: 'partial' },
      async execute(input: string, ctx) {
        const reply = await ctx.callModel(input);
        return JSON.parse(reply.type === 'text' ? reply.text : '').verdict as string;
      },
    });
  const check = async (reply?: string) => {
    const results = await checkAdapterConformance({
      createAdapter,
      modelUsage: () => ({ adapter: createAdapter(), input: 'claim', reply }),
    });
    return results.filter((r) => r.status !== 'unsupported').map((r) => [r.scenario, r.status]);
  };
  expect(await check('{"verdict":"valid"}')).toEqual([
    ['modelUsage', 'pass'],
    ['partialCoverage', 'unverified'],
  ]);
  expect(await check()).toEqual([
    ['modelUsage', 'fail'],
    ['partialCoverage', 'unverified'],
  ]);
});
test('validation rejects reused operation IDs in parallel recordings', async () => {
  const env = createEnvironment();
  env.tools.mock('parallel', true);
  const record = await runAgent(
    defineAdapter({
      name: 'parallel',
      capabilities: { tools: 'complete', models: 'unavailable' },
      async execute(_input: null, ctx) {
        await Promise.all([ctx.callTool('parallel', 1), ctx.callTool('parallel', 2)]);
      },
    }),
    { input: null },
    env,
  );
  const altered = structuredClone(record);
  const requests = altered.events.filter((event) => event.type === 'tool.requested');
  const first = requests[0]!.operationId,
    second = requests[1]!.operationId;
  for (const event of altered.events) {
    if ('operationId' in event && event.operationId === second) (event as { operationId: string }).operationId = first;
  }
  expect(() => validateExecution(altered)).toThrow('duplicate operation');
});
test('declarations the helper cannot check are unverified while undeclared capabilities remain unsupported', async () => {
  let calls = 0;
  const createAdapter = () =>
    defineAdapter({
      name: 'declared',
      capabilities: {
        tools: 'unavailable',
        models: 'unavailable',
        memory: 'complete',
        messages: 'partial',
        conversation: true,
        streaming: true,
        interceptModels: true,
        live: true,
      },
      execute(_input: null) {
        calls++;
        return 'done';
      },
    });
  const results = await checkAdapterConformance({ createAdapter });
  for (const scenario of ['memory', 'messages', 'conversation', 'streaming', 'interceptModels', 'live']) {
    expect(results).toContainEqual(
      expect.objectContaining({
        scenario,
        status: 'unverified',
        diagnostic: expect.stringContaining('cannot be verified'),
      }),
    );
  }
  for (const scenario of ['cancellation', 'blockedTool', 'parallelTools', 'modelUsage']) {
    expect(results).toContainEqual(expect.objectContaining({ scenario, status: 'unsupported' }));
  }
  expect(calls).toBe(0);
});
