import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createEnvironment,
  defineAdapter,
  defineModelCall,
  InfrastructureError,
  isTransportFailure,
  runAgent,
  runTrials,
  type Adapter,
  type ExecutionContext,
  type ExecutionError,
} from '../src/index.js';
import { APICallError, generateText } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { wrapAiAgent } from '../src/ai.js';
import { wrapOpenAI } from '../src/openai.js';

const http = (status: number, message = 'HTTP ' + status) => Object.assign(Error(message), { status });
const capabilities = { tools: 'complete', models: 'complete', live: true } as const;
const agent = (execute: (context: ExecutionContext) => Promise<unknown>, more: Partial<Adapter<null, unknown>> = {}) =>
  defineAdapter<null, unknown>({ name: 'agent', capabilities, execute: (_, context) => execute(context), ...more });

async function failure(adapter: Adapter<null, unknown>, mode: 'live' | 'mock' = 'live', env = createEnvironment()) {
  return runAgent(adapter, { input: null, mode }, env).then(
    () => {
      throw Error('Expected the run to fail.');
    },
    (error: ExecutionError) => error,
  );
}
const down = (status: number) => async () => {
  throw http(status);
};

describe('an HTTP 429 or 5xx from a model call is an outage', () => {
  test.each([429, 500, 529])('status %i through callModel', async (status) => {
    expect((await failure(agent((ctx) => ctx.callModel(null, down(status))))).origin).toBe('infrastructure');
  });

  test('through a wrapped client, with the SDK error left as it was', async () => {
    const thrown = http(503);
    const client = { chat: { completions: { create: async (_request: unknown) => Promise.reject(thrown) } } };
    let caught: unknown;
    const error = await failure(
      agent(async (ctx) => {
        try {
          return await wrapOpenAI(client, ctx).chat.completions.create({ model: 'm', messages: [] });
        } catch (e) {
          caught = e;
          throw e;
        }
      }),
    );
    expect(caught).toBe(thrown);
    expect(error.origin).toBe('infrastructure');
  });

  test('when the agent wraps it as a cause', async () => {
    const wrapped = agent((ctx) =>
      ctx.callModel(null, down(503)).catch((cause) => {
        throw Error('Could not answer', { cause });
      }),
    );
    expect((await failure(wrapped)).origin).toBe('infrastructure');
  });

  test('when it is scripted, and the trial is retried', async () => {
    let attempts = 0;
    const report = await runTrials(
      async (env) => {
        if (++attempts === 1) env.model.rejectOnce(http(503));
        else env.model.respondWithText('ok');
        await runAgent(
          agent((ctx) => ctx.callModel()),
          { input: null },
          env,
        );
      },
      { trials: 1, retries: 1 },
    );
    expect(report).toMatchObject({ verdict: 'pass' });
    expect(attempts).toBe(2);
  });
});

describe('an outage that the AI SDK retried', () => {
  /** A provider error as the AI SDK's providers throw it. The header keeps the SDK's retry delay short. */
  const providerError = (details: { statusCode?: number; cause?: unknown }) =>
    new APICallError({
      message: 'Provider failed',
      url: 'http://model.test',
      requestBodyValues: {},
      responseHeaders: { 'retry-after-ms': '1' },
      isRetryable: true,
      ...details,
    });

  test.each([
    ['a 503', { statusCode: 503 }],
    ['a refused connection', { cause: Object.assign(Error('connect'), { code: 'ECONNREFUSED' }) }],
  ])('%s', async (_, details) => {
    let calls = 0;
    const live = new MockLanguageModelV3({
      doGenerate: async () => {
        calls++;
        throw providerError(details);
      },
    });
    const retried = wrapAiAgent<null, string>({
      name: 'retried',
      live,
      run: async (_input, { model }) => (await generateText({ model, prompt: 'hi' })).text,
    });
    const error = await failure(retried as Adapter<null, unknown>);
    expect(calls).toBe(3);
    expect(error.message).toContain('Failed after 3 attempts');
    expect(error.origin).toBe('infrastructure');
  });

  test("another error's lastError is not followed", () => {
    expect(isTransportFailure(Object.assign(Error('queue failed'), { lastError: http(503) }))).toBe(false);
  });
});

describe("the same status on the agent's own errors is a failure", () => {
  test('when the app rejects a model reply', async () => {
    const strict = defineModelCall<null>({
      name: 'strict',
      call: async () => 'not JSON',
      parse: () => {
        throw http(502, 'Bad model output');
      },
    });
    expect((await failure(strict)).origin).toBe('agent');
  });

  test('when an earlier model call had an outage that the agent handled', async () => {
    const recovered = agent(async (ctx) => {
      await ctx.callModel(null, down(503)).catch(() => {});
      throw http(502, 'Bad model output');
    });
    expect((await failure(recovered)).origin).toBe('agent');
  });

  test('when a model call was refused for another reason', async () => {
    expect((await failure(agent((ctx) => ctx.callModel(null, down(400))))).origin).toBe('agent');
  });

  test('when a tool throws it', async () => {
    const env = createEnvironment();
    env.tools.intercept('save', down(503));
    expect(
      (
        await failure(
          agent((ctx) => ctx.callTool('save', {})),
          'live',
          env,
        )
      ).origin,
    ).toBe('agent');
  });
});

describe('isInfrastructure', () => {
  test('unreadable error fields cannot replace the failure or discard the execution', async () => {
    const thrown = Object.defineProperty(Error('original failure'), 'cause', {
      get() {
        throw Error('cannot read cause');
      },
    });
    const error = await failure(agent(() => Promise.reject(thrown)));
    expect(error).toMatchObject({
      origin: 'agent',
      execution: { status: 'failed', error: { message: 'original failure' } },
    });
    const report = await runTrials(
      async () => {
        throw thrown;
      },
      { trials: 1, retries: 1 },
    );
    expect(report.trials[0]).toMatchObject({ verdict: 'error', error: 'original failure' });
  });

  const direct = (isInfrastructure: Adapter<null, unknown>['isInfrastructure']) =>
    agent(() => Promise.reject(http(503)), { isInfrastructure });

  test('marks errors that did not come from a model call', async () => {
    expect((await failure(direct(undefined))).origin).toBe('agent');
    expect((await failure(direct(() => undefined))).origin).toBe('agent');
    expect((await failure(direct(isTransportFailure))).origin).toBe('infrastructure');
  });

  test('false overrules the default, and undefined keeps it', async () => {
    const reply = (isInfrastructure?: () => boolean | undefined) =>
      defineModelCall<null>({ name: 'reply', call: down(502), isInfrastructure });
    expect((await failure(reply(() => false))).origin).toBe('agent');
    expect((await failure(reply(() => undefined))).origin).toBe('infrastructure');
    const offline = () => Promise.reject(new TypeError('fetch failed'));
    expect((await failure(agent(offline, { isInfrastructure: () => false }))).origin).toBe('agent');
    const unreachable = () => Promise.reject(new InfrastructureError('no sandbox'));
    expect((await failure(agent(unreachable, { isInfrastructure: () => false }))).origin).toBe('agent');
  });

  test('a bound model call uses the rule of the adapter that runs it', async () => {
    const reply = defineModelCall<null>({ name: 'reply', call: down(502), isInfrastructure: () => false });
    const app = (isInfrastructure?: () => boolean) => agent((ctx) => reply.bind(ctx)(null), { isInfrastructure });
    expect((await failure(app())).origin).toBe('infrastructure');
    expect((await failure(app(() => false))).origin).toBe('agent');
  });

  test('a broken rule keeps the default', async () => {
    const reply = defineModelCall<null>({
      name: 'reply',
      call: down(503),
      isInfrastructure: () => {
        throw Error('typo');
      },
    });
    const error = await failure(reply);
    expect(error.origin).toBe('infrastructure');
    expect(error.message).toContain('isInfrastructure also failed: typo');
  });

  test('a rule that throws is reported, and the failure of the agent stays one', async () => {
    const error = await failure(
      direct(() => {
        throw Error('typo');
      }),
    );
    expect(error.origin).toBe('agent');
    expect(error.message).toBe('Agent failed: HTTP 503; isInfrastructure also failed: typo');
  });

  test.each([
    ['an async rule that rejects', async () => Promise.reject(Error('late'))],
    ['a rule that returns nothing usable', () => null],
  ])('%s is reported and marks nothing', async (_, rule) => {
    const error = await failure(direct(rule as unknown as Adapter<null, unknown>['isInfrastructure']));
    expect(error.origin).toBe('agent');
    expect(error.message).toBe(
      'Agent failed: HTTP 503; isInfrastructure also failed: isInfrastructure must return true, false or undefined',
    );
  });
});

describe('isInfrastructure is not asked about failures that already have an origin', () => {
  const asked = vi.fn(() => true);
  const ruled = (execute: (context: ExecutionContext) => Promise<unknown>) =>
    agent(execute, { isInfrastructure: asked });
  const run = (adapter: Adapter<null, unknown>, options: { timeout?: number; budget?: { modelCalls: number } } = {}) =>
    runAgent(adapter, { input: null, ...options }).catch((error: ExecutionError) => error) as Promise<ExecutionError>;
  beforeEach(() => asked.mockClear());

  test('a timeout', async () => {
    const error = await run(
      ruled(() => new Promise(() => {})),
      { timeout: 10 },
    );
    expect(error.execution.status).toBe('timed_out');
    expect(error.origin).toBe('agent');
    expect(asked).not.toHaveBeenCalled();
  });

  test('an exhausted budget', async () => {
    const error = await run(
      ruled((ctx) => ctx.callModel()),
      { budget: { modelCalls: 0 } },
    );
    expect(error.origin).toBe('budget');
    expect(asked).not.toHaveBeenCalled();
  });

  test('a capture failure', async () => {
    const error = await run(ruled(async () => () => {}));
    expect(error.origin).toBe('evidence');
    expect(asked).not.toHaveBeenCalled();
  });
});
