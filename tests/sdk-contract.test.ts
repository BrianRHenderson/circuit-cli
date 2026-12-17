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
  const requests: { url: string; body: unknown; signal?: AbortSignal | null }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')), signal: init?.signal });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, requests };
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
    choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content: 'hello', refusal: null } }],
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
    await expect(runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment())).rejects.toThrow('Streaming is unsupported');
    expect(requests).toHaveLength(0);
  });
});
