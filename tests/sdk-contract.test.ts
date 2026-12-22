// The wrappers against the real OpenAI and Anthropic SDKs, with a fake fetch in place of the API.
// These catch shape drift that the structural types in src/sdk can't.
import { describe, expect, test } from 'vitest';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { createEnvironment, defineAdapter, runAgent, type ExecutionContext } from '../src/core.js';
import { wrapOpenAI } from '../src/openai.js';
import { wrapAnthropic } from '../src/anthropic.js';

/** A fetch that answers every request with `body` and remembers the requests. */
function fakeFetch(body: unknown) {
  const requests: { method: string; url: string; body: unknown; signal?: AbortSignal | null }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const sent = init?.body ?? null;
    requests.push({
      method: init?.method ?? 'GET',
      url: String(url),
      body: typeof sent === 'string' ? JSON.parse(sent) : sent,
      signal: init?.signal,
    });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, requests };
}
/** Resource methods take different arguments; an ID or a body first gets most of them to send. */
const resourceArguments = {
  idFirst: ['id', { model: 'm', messages: [], stream: false }, {}],
  bodyFirst: [{ model: 'm', messages: [], input: 'x' }, {}],
};
/** Stands in for the page class the list methods build their reply with. */
class Page {}
/** The client's own methods that send a request, each with its own URL, so one can't stand in for another. */
const requestArguments: Record<string, unknown[]> = {
  get: ['/get', {}],
  post: ['/post', {}],
  patch: ['/patch', {}],
  put: ['/put', {}],
  delete: ['/delete', {}],
  request: [{ method: 'get', path: '/request' }],
  getAPIList: ['/getAPIList', Page, {}],
  requestAPIList: [Page, { method: 'get', path: '/requestAPIList' }],
  fetchWithTimeout: ['https://sdk.test/fetchWithTimeout', { method: 'get' }, 1000, new AbortController()],
};
/** Every method of the client and its resources, such as `chat.completions.parse`, with its owner. */
function publicMethods(root: object) {
  const methods: { name: string; call: () => unknown }[] = [];
  const seen = new Set<unknown>();
  const walk = (owner: any, path: string[]) => {
    if (seen.has(owner)) return;
    seen.add(owner);
    for (
      let proto = Object.getPrototypeOf(owner);
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto)
    )
      for (const key of Object.getOwnPropertyNames(proto)) {
        const method = Object.getOwnPropertyDescriptor(proto, key)!.value;
        if (typeof method !== 'function' || key === 'constructor' || key.startsWith('_')) continue;
        const own = requestArguments[key];
        for (const args of path.length ? Object.values(resourceArguments) : own ? [own] : [])
          methods.push({ name: [...path, key].join('.'), call: () => owner[key](...args) });
      }
    for (const [key, value] of Object.entries(owner))
      if (value && typeof value === 'object' && '_client' in value) walk(value, [...path, key]);
  };
  walk(root, []);
  return methods;
}
/** Calls every method, ignoring failures, and waits for anything a stream helper started. */
async function callAll(client: object) {
  const methods = publicMethods(client);
  for (const { call } of methods)
    try {
      const pending = call() as { done?: () => Promise<unknown> } | undefined;
      await Promise.race([
        Promise.allSettled([pending, pending?.done?.()]),
        new Promise((resolve) => setTimeout(resolve, 50)),
      ]);
    } catch {}
  return new Set(methods.map(({ name }) => name));
}
function adapter(execute: (ctx: ExecutionContext) => Promise<unknown>) {
  return defineAdapter<string, unknown>({
    name: 'contract',
    capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true, live: true },
    execute: (_input, ctx) => execute(ctx),
  });
}

describe('wrapOpenAI with the openai package', () => {
  const completion = {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model: 'gpt-test-2026',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        logprobs: null,
        message: { role: 'assistant', content: 'hello', refusal: null },
      },
    ],
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  };

  test('live mode sends the request through the real client and records usage', async () => {
    const { fetch, requests } = fakeFetch(completion);
    const client = new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 });
    const record = await runAgent(
      adapter(async (ctx) => {
        const reply = await wrapOpenAI(client, ctx).chat.completions.create({
          model: 'gpt-test',
          messages: [{ role: 'user', content: 'hi' }],
        });
        return reply.choices[0]!.message.content;
      }),
      { input: 'x', mode: 'live' },
      createEnvironment(),
    );
    expect(record.output).toBe('hello');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toMatch(/\/chat\/completions$/);
    expect(requests[0]!.body).toMatchObject({ model: 'gpt-test' });
    expect(record.metrics).toMatchObject({ tokens: 10 });
  });

  test('mock mode never fetches and returns a reply the client types accept', async () => {
    const { fetch, requests } = fakeFetch(completion);
    const client = new OpenAI({ apiKey: 'test', fetch });
    const env = createEnvironment();
    env.model.respondWithToolCall('getOrder', { id: 'ORD-1' });
    const record = await runAgent(
      adapter(async (ctx) => {
        const reply: OpenAI.Chat.ChatCompletion = await wrapOpenAI(client, ctx).chat.completions.create({
          model: 'gpt-test',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ type: 'function', function: { name: 'getOrder', parameters: { type: 'object' } } }],
        });
        const call = reply.choices[0]!.message.tool_calls![0]!;
        return call.type === 'function' ? call.function : call;
      }),
      { input: 'x' },
      env,
    );
    expect(requests).toHaveLength(0);
    expect(record.output).toEqual({ name: 'getOrder', arguments: '{"id":"ORD-1"}' });
  });
});

describe('mock mode keeps every SDK method off the network', { timeout: 60000 }, () => {
  /** Some stream helpers reject a promise nobody holds, which Vitest would report as an error. */
  async function ignoringOrphans(run: () => Promise<unknown>) {
    const listeners = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection').on('unhandledRejection', () => {});
    try {
      return await run();
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 50));
      process.removeAllListeners('unhandledRejection');
      for (const listener of listeners) process.on('unhandledRejection', listener);
    }
  }
  const clients = {
    openai: (fetch: typeof globalThis.fetch) =>
      new OpenAI({ apiKey: 'test', adminAPIKey: 'test', fetch, maxRetries: 0 }),
    anthropic: (fetch: typeof globalThis.fetch) => new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 }),
  };
  const wrap = (client: OpenAI | Anthropic, ctx: ExecutionContext) =>
    client instanceof OpenAI ? wrapOpenAI(client, ctx) : wrapAnthropic(client, ctx);

  test.each([
    [
      'openai',
      ['post', 'request', 'chat.completions.parse', 'chat.completions.stream', 'responses.create', 'embeddings.create'],
    ],
    ['anthropic', ['post', 'request', 'messages.parse', 'messages.countTokens', 'beta.messages.create', 'models.list']],
  ] as const)('%s', async (name, expected) => {
    // The unwrapped client shows that the walk really does send requests.
    const control = fakeFetch({});
    const names = await ignoringOrphans(() => callAll(clients[name](control.fetch)));
    expect([...(names as Set<string>)]).toEqual(expect.arrayContaining([...expected]));
    expect(control.requests.length).toBeGreaterThan(20);

    const { fetch, requests } = fakeFetch({});
    const refused: string[] = [];
    const agent = adapter(async (ctx) => {
      const fault = (error: Error) => {
        refused.push(error.message);
        ctx.fault!(error);
      };
      await callAll(wrap(clients[name](fetch), { ...ctx, fault }));
      return 'done';
    });
    await ignoringOrphans(() => expect(runAgent(agent, { input: 'x' }, createEnvironment())).rejects.toThrow());
    expect(requests).toHaveLength(0);
    // A method that crashes before sending would also send nothing, so count the refusals.
    const blocked = new Set(refused.map((message) => message.match(/blocked (\S+ \S+) in mock mode/)?.[1]));
    const sent = control.requests
      .filter((r) => !r.url.startsWith('data:'))
      .map((r) => r.method.toUpperCase() + ' ' + r.url.split('?')[0]);
    for (const method of Object.keys(requestArguments)) expect(sent.join('\n')).toContain('/' + method);
    expect(sent.filter((request) => !blocked.has(request))).toEqual([]);
  });

  test('names the blocked request, even when the agent catches the SDK error', async () => {
    const { fetch, requests } = fakeFetch({});
    const agent = adapter(async (ctx) => {
      const client = wrapOpenAI(new OpenAI({ apiKey: 'test', fetch }), ctx);
      return client.embeddings.create({ model: 'm', input: 'hi' }).then(
        () => 'sent',
        () => 'recovered',
      );
    });
    await expect(runAgent(agent, { input: 'x' }, createEnvironment())).rejects.toMatchObject({
      origin: 'harness',
      message: expect.stringContaining(
        'wrapOpenAI blocked POST https://api.openai.com/v1/embeddings in mock mode. ' +
          'Only chat.completions.create, responses.create, chat.completions.parse, responses.parse can be scripted.',
      ),
    });
    expect(requests).toHaveLength(0);
  });

  test.each(['openai', 'anthropic'] as const)(
    '%s client.post is blocked in mock mode and sends in live mode',
    async (name) => {
      const { fetch, requests } = fakeFetch({ ok: true });
      const post = (ctx: ExecutionContext) => wrap(clients[name](fetch), ctx).post('/things', { body: {} });
      const recovering = adapter((ctx) =>
        post(ctx).then(
          () => 'sent',
          () => 'recovered',
        ),
      );
      await expect(runAgent(recovering, { input: 'x' }, createEnvironment())).rejects.toMatchObject({
        origin: 'harness',
        message: expect.stringMatching(/blocked POST .*\/things in mock mode/),
      });
      expect(requests).toHaveLength(0);

      // The SDK's reply carries a hidden request ID, which a record can't hold, so keep a plain copy.
      const plain = adapter(async (ctx) => ({ ...((await post(ctx)) as object) }));
      const record = await runAgent(plain, { input: 'x', mode: 'live' }, createEnvironment());
      expect(record.output).toMatchObject({ ok: true });
      expect(requests.map((r) => r.url)).toEqual([expect.stringMatching(/\/things$/)]);
    },
  );

  const file = () => new File(['x'], 'notes.txt');
  test.each([
    [
      'wrapOpenAI blocked POST https://api.openai.com/v1/files',
      (ctx: ExecutionContext, fetch: typeof globalThis.fetch) =>
        wrapOpenAI(clients.openai(fetch), ctx).files.create({ file: file(), purpose: 'assistants' }),
    ],
    [
      'wrapAnthropic blocked POST https://api.anthropic.com/v1/files',
      (ctx: ExecutionContext, fetch: typeof globalThis.fetch) =>
        wrapAnthropic(clients.anthropic(fetch), ctx).beta.files.upload({ file: file() }),
    ],
  ])('an upload names its POST: %s', async (message, upload) => {
    const { fetch, requests } = fakeFetch({});
    const agent = adapter((ctx) => upload(ctx, fetch));
    await expect(runAgent(agent, { input: 'x' }, createEnvironment())).rejects.toThrow(message);
    expect(requests).toHaveLength(0);
  });

  test('withOptions keeps the wrapping, even with its own fetch', async () => {
    const { fetch, requests } = fakeFetch({});
    const env = createEnvironment();
    env.model.respondWithText('one').respondWithText('two');
    const record = await runAgent(
      adapter(async (ctx) => {
        const openai = wrapOpenAI(new OpenAI({ apiKey: 'test', fetch }), ctx).withOptions({ timeout: 5, fetch });
        const anthropic = wrapAnthropic(new Anthropic({ apiKey: 'test', fetch }), ctx).withOptions({
          timeout: 5,
          fetch,
        });
        const a = await openai.chat.completions.create({ model: 'm', messages: [] });
        const b = await anthropic.messages.create({ model: 'm', max_tokens: 1, messages: [] });
        return [a.choices[0]!.message.content, b.content[0]];
      }),
      { input: 'x' },
      env,
    );
    expect(record.output).toEqual(['one', { type: 'text', text: 'two' }]);
    const leak = adapter((ctx) =>
      wrapOpenAI(new OpenAI({ apiKey: 'test', fetch }), ctx)
        .withOptions({ fetch })
        .embeddings.create({ model: 'm', input: 'x' }),
    );
    await expect(runAgent(leak, { input: 'x' }, createEnvironment())).rejects.toThrow('wrapOpenAI blocked POST');
    expect(requests).toHaveLength(0);
  });

  test('covers a subclass whose constructor drops the options', async () => {
    const { fetch, requests } = fakeFetch({});
    class TeamClient extends OpenAI {
      constructor() {
        super({ apiKey: 'test', fetch, maxRetries: 0 });
      }
    }
    const agent = adapter((ctx) => wrapOpenAI(new TeamClient(), ctx).models.list());
    await expect(runAgent(agent, { input: 'x' }, createEnvironment())).rejects.toThrow('wrapOpenAI blocked GET');
    expect(requests).toHaveLength(0);
  });

  test.each(['mock', 'live'] as const)(
    'a method a subclass adds still goes through Circuit in %s mode',
    async (mode) => {
      const { fetch } = fakeFetch({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'm',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'reply', refusal: null } }],
      });
      class TeamClient extends OpenAI {
        async ask() {
          return (await this.chat.completions.create({ model: 'm', messages: [] })).choices[0]!.message.content;
        }
        // An override of one of the client's own methods, one that `create` doesn't use itself.
        override put(): any {
          return this.ask();
        }
      }
      const env = createEnvironment();
      env.model.respondWithText('reply');
      const agent = adapter((ctx) => wrapOpenAI(new TeamClient({ apiKey: 'test', fetch, maxRetries: 0 }), ctx).put());
      const record = await runAgent(agent, { input: 'x', mode }, env);
      expect(record.output).toBe('reply');
      expect(record.metrics).toMatchObject({ modelCalls: 1 });
    },
  );

  test.each(['openai', 'anthropic'] as const)('%s builds URLs and requests through a wrapped client', async (name) => {
    const { fetch } = fakeFetch({});
    const agent = adapter(async (ctx) => {
      const client = wrap(clients[name](fetch), ctx);
      const { url } = await client.buildRequest({ method: 'get', path: '/built' });
      return [client.buildURL('/built', null), url];
    });
    const record = await runAgent(agent, { input: 'x' }, createEnvironment());
    expect(record.output).toEqual([expect.stringMatching(/\/built$/), expect.stringMatching(/\/built$/)]);
  });

  test('live mode still sends through withOptions', async () => {
    const { fetch, requests } = fakeFetch({
      id: 'x',
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'live', refusal: null } }],
    });
    const record = await runAgent(
      adapter(async (ctx) => {
        const client = wrapOpenAI(new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }), ctx).withOptions({
          baseURL: 'https://gateway.test/v1',
        });
        return (await client.chat.completions.create({ model: 'm', messages: [] })).choices[0]!.message.content;
      }),
      { input: 'x', mode: 'live' },
      createEnvironment(),
    );
    expect(record.output).toBe('live');
    expect(record.metrics).toMatchObject({ modelCalls: 1 });
    expect(requests.map((r) => r.url)).toEqual(['https://gateway.test/v1/chat/completions']);
  });
});

describe('wrapAnthropic with the @anthropic-ai/sdk package', () => {
  const message = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test-2026',
    content: [{ type: 'text', text: 'hello' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 7, output_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 20 },
  };

  test('live mode sends the request through the real client and counts cache reads', async () => {
    const { fetch, requests } = fakeFetch(message);
    const client = new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 });
    const record = await runAgent(
      adapter(async (ctx) => {
        const reply = await wrapAnthropic(client, ctx).messages.create({
          model: 'claude-test',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'hi' }],
        });
        return reply.content[0]!.type === 'text' ? reply.content[0]!.text : null;
      }),
      { input: 'x', mode: 'live' },
      createEnvironment(),
    );
    expect(record.output).toBe('hello');
    expect(requests[0]!.url).toMatch(/\/messages$/);
    expect(record.metrics).toMatchObject({ tokens: 30 });
  });

  test('mock mode never fetches', async () => {
    const { fetch, requests } = fakeFetch(message);
    const client = new Anthropic({ apiKey: 'test', fetch });
    const env = createEnvironment();
    env.model.respondWithText('scripted');
    const record = await runAgent(
      adapter(async (ctx) => {
        const reply: Anthropic.Message = await wrapAnthropic(client, ctx).messages.create({
          model: 'claude-test',
          max_tokens: 10,
          messages: [{ role: 'user', content: 'hi' }],
        });
        return reply.content;
      }),
      { input: 'x' },
      env,
    );
    expect(requests).toHaveLength(0);
    expect(record.output).toEqual([{ type: 'text', text: 'scripted' }]);
  });

  test('a streaming request fails before any fetch', async () => {
    const { fetch, requests } = fakeFetch(message);
    const client = new Anthropic({ apiKey: 'test', fetch });
    const agent = adapter((ctx) =>
      wrapAnthropic(client, ctx).messages.create({ model: 'claude-test', max_tokens: 10, messages: [], stream: true }),
    );
    await expect(runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment())).rejects.toThrow(
      'Streaming is unsupported',
    );
    expect(requests).toHaveLength(0);
  });
});
