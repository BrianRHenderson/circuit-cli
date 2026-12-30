import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { ToolLoopAgent, generateText, stepCountIs, tool, type LanguageModel, type ToolSet } from 'ai';
import { APICallError } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { interceptOwnTools, wrapAiAgent } from '../src/ai.js';
import { createEnvironment, ExecutionError, runAgent } from '../src/core.js';
import { expect as circuitExpect, InconclusiveError } from '../src/matchers.js';
import { RunBudgetCounter } from '../src/run-budget.js';
import { runTrials } from '../src/trials.js';

/** Production code: an agent factory that takes its model and tools, as the wrapping guide shows. */
function createSupportAgent({ model, tools }: { model: LanguageModel; tools: ToolSet }) {
  return new ToolLoopAgent({ model, tools, instructions: 'Look up orders.', stopWhen: stepCountIs(4) });
}
function supportTools(log: string[]) {
  return {
    getOrder: tool({
      description: 'Look up an order',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async ({ orderId }) => {
        log.push('real getOrder ' + orderId);
        return { orderId, status: 'shipped' };
      },
    }),
  };
}
function wrapped(log: string[], live?: MockLanguageModelV3) {
  return wrapAiAgent<string, string>({
    name: 'support',
    live,
    run: async (input, { model, tools, signal }) =>
      (
        await createSupportAgent({ model, tools: tools(supportTools(log)) }).generate({
          prompt: input,
          abortSignal: signal,
        })
      ).text,
  });
}

describe('wrapAiAgent', () => {
  test('runs your own agent against mocks and never calls the real tools in mock mode', async () => {
    const log: string[] = [];
    const env = createEnvironment();
    env.tools.mock('getOrder', { status: 'mocked' });
    env.model.respondWithToolCall('getOrder', { orderId: 'ORD-1' }).respondWithText('It shipped.');
    const record = await runAgent(wrapped(log), { input: 'Where is ORD-1?' }, env);
    expect(record.output).toBe('It shipped.');
    expect(log).toEqual([]);
    expect(record.coverage).toMatchObject({ tools: 'complete', models: 'complete' });
    expect(record.events.filter((e) => e.type === 'tool.succeeded')).toHaveLength(1);
  });

  test('blocks an unmocked tool and fails the run', async () => {
    const env = createEnvironment();
    env.model.respondWithToolCall('getOrder', { orderId: 'ORD-1' }).respondWithText('never');
    await expect(runAgent(wrapped([]), { input: 'x' }, env)).rejects.toBeInstanceOf(ExecutionError);
  });

  test('rejects invalid arguments before the tool runs', async () => {
    const env = createEnvironment();
    env.tools.mock('getOrder', {});
    env.model.respondWithToolCall('getOrder', { orderId: 7 });
    await expect(runAgent(wrapped([]), { input: 'x' }, env)).rejects.toThrow('Invalid arguments for tool getOrder');
  });

  test('live mode runs the real tools only when the test intercepts them', async () => {
    const log: string[] = [];
    let step = 0;
    const live = new MockLanguageModelV3({
      modelId: 'live-model',
      doGenerate: async () => ({
        content:
          step++ === 0
            ? [{ type: 'tool-call', toolCallId: 'a', toolName: 'getOrder', input: '{"orderId":"ORD-2"}' }]
            : [{ type: 'text', text: 'Shipped, really.' }],
        finishReason: { unified: step === 1 ? 'tool-calls' : 'stop', raw: undefined },
        warnings: [],
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      }),
    });
    const env = createEnvironment();
    await expect(runAgent(wrapped(log, live), { input: 'x', mode: 'live' }, env)).rejects.toThrow('blocked');
    expect(log).toEqual([]);
    step = 0;
    interceptOwnTools(env.tools, supportTools(log));
    const record = await runAgent(wrapped(log, live), { input: 'x', mode: 'live' }, env);
    expect(record.output).toBe('Shipped, really.');
    expect(log).toEqual(['real getOrder ORD-2']);
    expect(record.provenance.requestedModel).toBe('live-model');
  });
});

describe('wrapAiAgent tool errors', () => {
  test('a tool error on the last step is reported, not hidden behind the step limit', async () => {
    const env = createEnvironment();
    env.model.respondWithToolCall('getOrder', { orderId: 'ORD-1' });
    const agent = wrapAiAgent<string, string>({
      name: 'one-step',
      run: async (input, { model, tools, signal }) => {
        const result = await new ToolLoopAgent({
          model,
          tools: tools(supportTools([])),
          stopWhen: stepCountIs(1),
        }).generate({
          prompt: input,
          abortSignal: signal,
        });
        if (result.finishReason === 'tool-calls') throw Error('Maximum steps reached');
        return result.text;
      },
    });
    const error = await runAgent(agent, { input: 'x' }, env).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExecutionError);
    expect(String((error as Error).message)).toContain('blocked');
    expect(String((error as Error).message)).not.toContain('Maximum steps');
  });

  test('records no agent hash unless one is given', async () => {
    const env = createEnvironment();
    env.model.respondWithText('ok');
    expect((await runAgent(wrapped([]), { input: 'x' }, env)).provenance.agentHash).toBeNull();
    const hashed = wrapAiAgent<string, string>({ name: 'h', agentHash: 'abc', run: async () => 'ok' });
    expect((await runAgent(hashed, { input: 'x' }, createEnvironment())).provenance.agentHash).toBe('abc');
  });
});

function liveReply(interrupted = false) {
  let step = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content:
        step++ === 0
          ? ['a', 'b'].map((toolCallId) => ({
              type: 'tool-call' as const,
              toolName: 'lookup',
              toolCallId,
              input: '{}',
            }))
          : [{ type: 'text', text: 'done' }],
      finishReason: { unified: interrupted ? 'length' : step === 1 ? 'tool-calls' : 'stop', raw: undefined },
      warnings: [],
      usage: {
        inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 4, text: 1, reasoning: 3 },
      },
    }),
  });
}
test('interception preserves concurrent AI SDK execution options', async () => {
  const calls: string[] = [];
  const defs = {
    lookup: tool({
      inputSchema: z.object({}),
      execute: async (_, opts) => {
        await Promise.resolve();
        calls.push(opts.toolCallId + ':' + opts.messages.length);
        return 'ok';
      },
    }),
  };
  const env = createEnvironment();
  interceptOwnTools(env.tools, defs);
  const agent = wrapAiAgent({
    name: 'options',
    live: liveReply(),
    run: async (_, { model, tools }) =>
      (await new ToolLoopAgent({ model, tools: tools(defs) }).generate({ prompt: 'question' })).text,
  });
  await runAgent(agent, { input: 'x', mode: 'live' }, env);
  expect(calls.sort()).toEqual(['a:1', 'b:1']);
});
test('catching a provider-executed tool error cannot prove the tool was never called', async () => {
  const agent = wrapAiAgent({
    name: 'fallback',
    live: new MockLanguageModelV3({
      doGenerate: async () => ({
        ...(await liveReply().doGenerate({ prompt: [] })),
        content: [{ type: 'tool-call', toolCallId: 'a', toolName: 'search', input: '{}', providerExecuted: true }],
      }),
    }),
    run: async (_, { model }) => {
      await expect(model.doGenerate({ prompt: [] })).rejects.toThrow('Provider-executed tools are unsupported');
      return 'fallback';
    },
  });
  const record = await runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment());
  expect(record.coverage.tools).toBe('partial');
  expect(() => circuitExpect(record).not.toHaveCalledTool('search')).toThrow(InconclusiveError);
});

test('malformed AI SDK content still consumes the declared maximum before another request', async () => {
  const live = new MockLanguageModelV3({
    doGenerate: async () => ({
      ...(await liveReply(true).doGenerate({ prompt: [] })),
      // A nonconforming provider can return token counts without the promised array.
      content: null as unknown as [],
    }),
  });
  const agent = wrapAiAgent({
    name: 'malformed',
    live,
    maxModelCallCost: 1,
    run: async (_, { model }) => model.doGenerate({ prompt: [] }),
  });
  const env = createEnvironment();
  const budget = new RunBudgetCounter({ cost: 1 });
  env.runBudget = budget;
  const run = () => runAgent(agent, { input: 'x', mode: 'live' }, env);
  await expect(run()).rejects.toMatchObject({
    origin: 'interruption',
    execution: { metrics: { tokens: 6, reasoningTokens: 3 } },
  });
  await expect(run()).rejects.toMatchObject({ origin: 'harness' });
  expect(live.doGenerateCalls).toHaveLength(1);
  expect(budget.snapshot()).toMatchObject({ cost: 1, blocked: 1 });
});

test('interrupted AI SDK generations retain usage and cannot count against the model', async () => {
  const agent = wrapAiAgent({
    name: 'capped',
    live: liveReply(true),
    run: async (_, { model }) => model.doGenerate({ prompt: [] }),
  });
  await expect(runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment())).rejects.toMatchObject({
    origin: 'interruption',
    execution: { metrics: { tokens: 6, reasoningTokens: 3 } },
  });
});

test('an interruption after an outage that the AI SDK retried is not a conclusive failure', async () => {
  let calls = 0;
  const interrupted = liveReply(true);
  const agent = wrapAiAgent({
    name: 'retried',
    live: new MockLanguageModelV3({
      doGenerate: async (options) => {
        if (++calls > 1) return interrupted.doGenerate(options);
        throw new APICallError({
          message: 'busy',
          url: 'http://localhost',
          requestBodyValues: {},
          statusCode: 503,
          // No wait before the SDK's own retry.
          responseHeaders: { 'retry-after-ms': '0' },
        });
      },
    }),
    // The SDK throws a RetryError here. It has the interruption as `lastError`, and no `cause`.
    run: async (_, { model }) => (await generateText({ model, prompt: 'hi' })).text,
  });
  const report = await runTrials(async (env) => void (await runAgent(agent, { input: 'x', mode: 'live' }, env)), {
    trials: 1,
    retries: 1,
  });
  expect(calls).toBe(2);
  expect(report).toMatchObject({ verdict: 'error', failed: 0, errors: 1, conclusiveSuccessInterval: null });
  expect(report.trials[0]!.attempts).toHaveLength(1);
  expect(report.trials[0]!.error).toContain('Failed after 2 attempts');
});
