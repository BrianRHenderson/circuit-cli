// The OpenAI methods Circuit routes, and what it does about the ones it doesn't, with the real SDK.
import OpenAI from 'openai';
import { zodResponseFormat, zodTextFormat } from 'openai/helpers/zod';
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { expect as circuitExpect } from '../src/matchers.js';
import { createEnvironment, defineAdapter, runAgent, type ExecutionContext } from '../src/core.js';
import { wrapAnthropic } from '../src/anthropic.js';
import { wrapOpenAI } from '../src/openai.js';

const verdict = z.object({ verdict: z.string() });
const json = '{"verdict":"valid"}';
const chat = (message: object = { content: json }) => ({
  id: 'c',
  object: 'chat.completion',
  created: 0,
  model: 'gpt-real',
  choices: [
    { index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', refusal: null, ...message } },
  ],
  usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
});
const message = (content: object) => ({
  type: 'message',
  id: 'm',
  role: 'assistant',
  status: 'completed',
  content: [content],
});
const text = (value: string) => message({ type: 'output_text', text: value, annotations: [] });
const response = (output: object[] = [text(json)], rest: object = {}) => ({
  id: 'r',
  object: 'response',
  created_at: 0,
  model: 'gpt-real',
  status: 'completed',
  output,
  error: null,
  incomplete_details: null,
  usage: {
    input_tokens: 7,
    output_tokens: 3,
    total_tokens: 10,
    input_tokens_details: { cached_tokens: 2 },
    output_tokens_details: { reasoning_tokens: 1 },
  },
  ...rest,
});

/** A client that answers every request with `body`, and the requests it sent. */
function openAI(body: unknown) {
  const sent: string[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push((init?.method ?? 'GET').toUpperCase() + ' ' + new URL(String(url)).pathname);
    return Response.json(body);
  };
  return { client: new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }), fetch, sent };
}
function run(call: (ctx: ExecutionContext) => Promise<unknown>, mode: 'mock' | 'live', env = createEnvironment()) {
  const agent = defineAdapter<null, unknown>({
    name: 'routes',
    capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true, live: true },
    execute: (_input, ctx) => call(ctx),
  });
  return runAgent(agent, { input: null, mode }, env);
}

/** Each routed method: how an agent calls it, the API's reply, and the endpoint. */
const routed = {
  'chat.completions.create': {
    body: chat(),
    path: 'POST /v1/chat/completions',
    call: async (client: OpenAI) =>
      (await client.chat.completions.create({ model: 'gpt', messages: [] })).choices[0]!.message.content,
  },
  'chat.completions.parse': {
    body: chat(),
    path: 'POST /v1/chat/completions',
    call: async (client: OpenAI) =>
      (
        await client.chat.completions.parse({
          model: 'gpt',
          messages: [],
          response_format: zodResponseFormat(verdict, 'verdict'),
        })
      ).choices[0]!.message.parsed,
  },
  'responses.create': {
    body: response(),
    path: 'POST /v1/responses',
    call: async (client: OpenAI) => (await client.responses.create({ model: 'gpt', input: 'hi' })).output_text,
  },
  'responses.parse': {
    body: response(),
    path: 'POST /v1/responses',
    call: async (client: OpenAI) =>
      (await client.responses.parse({ model: 'gpt', input: 'hi', text: { format: zodTextFormat(verdict, 'verdict') } }))
        .output_parsed,
  },
};
describe.each(Object.entries(routed))('%s', (name, { body, path, call }) => {
  const expected = name.endsWith('parse') ? { verdict: 'valid' } : json;

  test('uses the script in mock mode', async () => {
    const { client, sent } = openAI(body);
    const env = createEnvironment();
    env.model.respondWithText(json);
    const record = await run((ctx) => call(wrapOpenAI(client, ctx)), 'mock', env);
    expect(record.output).toEqual(expected);
    expect(sent).toEqual([]);
    expect(record).toMatchObject({ metrics: { modelCalls: 1 }, coverage: { models: 'complete' } });
  });

  test('sends one request in live mode and records it', async () => {
    const { client, sent } = openAI(body);
    const record = await run(
      (ctx) => call(wrapOpenAI(client, ctx, { pricing: { perMillionInput: 1, perMillionOutput: 1, reference: 'p' } })),
      'live',
    );
    expect(record.output).toEqual(expected);
    expect(sent).toEqual([path]);
    expect(record).toMatchObject({
      metrics: { modelCalls: 1, tokens: 10, cost: 0.00001 },
      coverage: { models: 'complete', tools: 'complete' },
    });
    expect(record.events.find((e) => e.type === 'model.responded')).toMatchObject({
      result: { type: 'text', text: json },
      usage: { model: 'gpt-real' },
    });
  });

  if (name.endsWith('parse'))
    test('a reply the parser refuses is still recorded', async () => {
      const env = createEnvironment();
      env.model.respondWithText('not JSON');
      const caught = await run(
        (ctx) => call(wrapOpenAI(openAI(body).client, ctx)).catch(() => 'recovered'),
        'mock',
        env,
      );
      expect(caught.output).toBe('recovered');
      expect(caught.events.map((e) => e.type)).toContain('model.responded');
    });
});

describe('responses.create', () => {
  test('a scripted tool call has the shape the agent loop needs', async () => {
    const env = createEnvironment();
    env.model
      .respond({ type: 'tool_calls', text: 'Checking.', calls: [{ name: 'getOrder', input: { id: 7 } }] })
      .respondWithText('Shipped.');
    env.tools.mock('getOrder', { status: 'shipped' });
    const record = await run(
      async (ctx) => {
        const client = wrapOpenAI(openAI({}).client, ctx);
        const input: OpenAI.Responses.ResponseInput = [{ role: 'user', content: 'Where is order 7?' }];
        const tools: OpenAI.Responses.Tool[] = [
          { type: 'function', name: 'getOrder', parameters: {}, strict: false },
          { type: 'web_search' },
        ];
        for (;;) {
          const reply: OpenAI.Responses.Response = await client.responses.create({
            model: 'gpt',
            instructions: 'Be brief.',
            input,
            tools,
          });
          const calls = reply.output.filter((item) => item.type === 'function_call');
          if (!calls.length) return reply.output_text;
          input.push(...(reply.output as OpenAI.Responses.ResponseInput));
          for (const call of calls) {
            const output = JSON.stringify(await ctx.callTool(call.name, JSON.parse(call.arguments)));
            input.push({ type: 'function_call_output', call_id: call.call_id, output });
          }
        }
      },
      'mock',
      env,
    );
    expect(record.output).toBe('Shipped.');
    const requests = record.events
      .filter((e) => e.type === 'model.requested')
      .map((e) => e.input as { input: { type?: string }[] });
    expect(requests[0]).toMatchObject({ model: 'gpt', instructions: 'Be brief.', tools: ['getOrder', 'web_search'] });
    expect(requests[1]!.input.map((item) => item.type)).toEqual([
      undefined,
      'message',
      'function_call',
      'function_call_output',
    ]);
  });

  const live = (body: object) =>
    run(
      async (ctx) =>
        (await wrapOpenAI(openAI(body).client, ctx).responses.create({ model: 'gpt', input: 'hi' })).output_text,
      'live',
    );
  test('records text and function calls together, with usage', async () => {
    const call = {
      type: 'function_call',
      id: 'f',
      call_id: 'c',
      name: 'getOrder',
      arguments: '{"id":7}',
      status: 'completed',
    };
    const record = await live(response([{ type: 'reasoning', id: 'x', summary: [] }, text('Checking.'), call]));
    expect(record.events.find((e) => e.type === 'model.responded')).toMatchObject({
      result: { type: 'tool_calls', text: 'Checking.', calls: [{ name: 'getOrder', input: { id: 7 } }] },
      usage: { tokens: 10, cachedTokens: 2, reasoningTokens: 1 },
    });
  });

  test("one of OpenAI's own tools lowers tool coverage", async () => {
    const search = { type: 'web_search_call', id: 'w', status: 'completed' };
    expect((await live(response([search, text('Found.')]))).coverage).toMatchObject({
      tools: 'partial',
      models: 'complete',
    });
    await expect(live(response([{ type: 'computer_call', id: 'w' }]))).rejects.toThrow(
      'the model replied with computer_call',
    );
  });

  test.each([
    ['max_output_tokens', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }],
    ['overloaded', { status: 'failed', error: { code: 'server_error', message: 'overloaded' } }],
    ['queued', { status: 'queued' }],
  ])('an unfinished response fails: %s', async (reason, rest) => {
    await expect(live(response([], rest))).rejects.toThrow('Model interrupted: ' + reason);
  });

  test('an unfinished response still lowers tool coverage for the tools it ran', async () => {
    const search = { type: 'web_search_call', id: 'w', status: 'completed' };
    const failed = live(
      response([search], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }),
    );
    await expect(failed).rejects.toMatchObject({ execution: { coverage: { tools: 'partial' } } });
  });

  test('records a stored prompt and conversation', async () => {
    const env = createEnvironment();
    env.model.respondWithText('ok');
    const params = { prompt: { id: 'pmpt_1', variables: { city: 'Oslo' } }, conversation: 'conv_1' };
    const record = await run(
      async (ctx) => (await wrapOpenAI(openAI({}).client, ctx).responses.create(params)).output_text,
      'mock',
      env,
    );
    expect(record.events.find((e) => e.type === 'model.requested')?.input).toEqual({ ...params, tools: [] });
  });

  test('a refusal and streaming fail and say so', async () => {
    await expect(live(response([message({ type: 'refusal', refusal: 'No.' })]))).rejects.toThrow(
      'The model refused: No.',
    );
    const stream = run(
      (ctx) => wrapOpenAI(openAI({}).client, ctx).responses.create({ model: 'gpt', input: 'hi', stream: true }),
      'mock',
    );
    await expect(stream).rejects.toThrow('Streaming is unsupported');
  });
});

describe('a live request outside the routed methods', () => {
  test.each([
    [
      'OpenAI',
      (ctx: ExecutionContext, { client }: ReturnType<typeof openAI>) =>
        wrapOpenAI(client, ctx).embeddings.create({ model: 'm', input: 'x' }),
    ],
    [
      'OpenAI after withOptions',
      (ctx: ExecutionContext, { client }: ReturnType<typeof openAI>) =>
        wrapOpenAI(client, ctx).withOptions({ timeout: 5 }).embeddings.create({ model: 'm', input: 'x' }),
    ],
    [
      'Anthropic',
      (ctx: ExecutionContext, { fetch }: ReturnType<typeof openAI>) =>
        wrapAnthropic(new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 }), ctx).messages.countTokens({
          model: 'm',
          messages: [],
        }),
    ],
  ])('lowers model coverage: %s', async (_name, call) => {
    const api = openAI({ data: [], input_tokens: 1 });
    const record = await run(async (ctx) => (await call(ctx, api), 'done'), 'live');
    expect(api.sent).toHaveLength(1);
    expect(record.coverage).toMatchObject({ models: 'partial', tools: 'complete' });
    expect(() => circuitExpect(record).toHaveModelCallsAtMost(0)).toThrow(/coverage/);
  });

  test('a GET does not, because it runs no model', async () => {
    const api = openAI({ data: [] });
    const record = await run(async (ctx) => (await wrapOpenAI(api.client, ctx).models.list(), 'done'), 'live');
    expect(api.sent).toEqual(['GET /v1/models']);
    expect(record.coverage.models).toBe('complete');
  });

  test('a client that its class cannot copy keeps sending through the original', async () => {
    const api = openAI({ data: [] });
    class TeamClient extends OpenAI {
      constructor(team?: { key: string }) {
        super({ apiKey: team?.key ?? 'lost', fetch: api.fetch, maxRetries: 0 });
      }
    }
    const client = new TeamClient({ key: 'team-key' });
    let key = '';
    await run(async (ctx) => {
      const wrapped = wrapOpenAI(client, ctx);
      key = wrapped.apiKey as string;
      await wrapped.embeddings.create({ model: 'm', input: 'x' });
      return 'done';
    }, 'live');
    expect(key).toBe('team-key');
    expect(api.sent).toHaveLength(1);
  });
});

describe('parse on a copy of the client', () => {
  const parse = (client: OpenAI, ctx: ExecutionContext, tools?: OpenAI.Chat.ChatCompletionTool[]) =>
    wrapOpenAI(client, ctx)
      .chat.completions.parse({
        model: 'gpt',
        messages: [],
        tools,
        response_format: zodResponseFormat(verdict, 'verdict'),
      })
      .then((reply) => reply.choices[0]!.message.parsed);

  test("the SDK's input checks run before a request is paid for", async () => {
    const { client, sent } = openAI(chat());
    const loose: OpenAI.Chat.ChatCompletionTool = { type: 'function', function: { name: 'f', parameters: {} } };
    await expect(run((ctx) => parse(client, ctx, [loose]), 'live')).rejects.toThrow('strict');
    expect(sent).toEqual([]);
  });

  test("a failed call keeps its own error, not the SDK's connection error", async () => {
    await expect(run((ctx) => parse(openAI({}).client, ctx), 'mock')).rejects.toThrow(
      'No scripted model response remains',
    );
  });

  test('a scripted parse asks for no key', async () => {
    const env = createEnvironment();
    env.model.respondWithText(json);
    const client = new OpenAI({
      apiKey: async () => {
        throw Error('no credentials here');
      },
    });
    expect((await run((ctx) => parse(client, ctx), 'mock', env)).output).toEqual({ verdict: 'valid' });
  });

  test('a live client that cannot be copied parses by itself, unrecorded', async () => {
    const api = openAI(chat());
    class Uncopyable extends OpenAI {
      override withOptions(): this {
        throw Error('One client only.');
      }
    }
    const client = new Uncopyable({ apiKey: 'test', fetch: api.fetch, maxRetries: 0 });
    const record = await run((ctx) => parse(client, ctx), 'live');
    expect(record.output).toEqual({ verdict: 'valid' });
    expect(api.sent).toHaveLength(1);
    expect(record.coverage.models).toBe('partial');
  });
});

describe('the copy that watches live requests', () => {
  const embed = async (client: OpenAI) =>
    (
      await run(
        async (ctx) => (await wrapOpenAI(client, ctx).embeddings.create({ model: 'm', input: 'x' }), 'done'),
        'live',
      )
    ).coverage.models;

  test('is still used after a key function has set the key', async () => {
    const { fetch } = openAI({ data: [] });
    const client = new OpenAI({ apiKey: async () => 'fresh', fetch, maxRetries: 0 });
    await client.models.list();
    expect(await embed(client)).toBe('partial');
  });

  test("is not used when a method on the original is stubbed, so the stub isn't skipped", async () => {
    const { client, sent } = openAI({ data: [] });
    client.embeddings.create = (async () => ({ data: [] })) as never;
    expect(await embed(client)).toBe('complete');
    expect(sent).toEqual([]);
  });
});

test('a hand-written client keeps its own parse', async () => {
  const fake = { chat: { completions: { create: async () => chat(), parse: async () => 'its own' } } };
  expect((await run((ctx) => wrapOpenAI(fake, ctx).chat.completions.parse(), 'mock')).output).toBe('its own');
});
