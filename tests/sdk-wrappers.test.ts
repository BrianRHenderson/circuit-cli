import { describe, expect, test } from 'vitest';
import { createEnvironment, defineAdapter, runAgent, type ExecutionContext } from '../src/core.js';
import { controlledTools, wrapOpenAI, type OpenAIChatCompletion } from '../src/openai.js';
import { wrapAnthropic, type AnthropicMessage } from '../src/anthropic.js';

/** Stands in for `new OpenAI()`: a class whose method needs `this`. */
class FakeOpenAI {
  calls = 0;
  readonly chat = {
    completions: {
      owner: this,
      async create(
        this: { owner: FakeOpenAI },
        params: { model: string; messages: unknown[]; stream?: boolean },
        options?: { signal?: AbortSignal },
      ) {
        this.owner.calls++;
        if (!options?.signal) throw Error('no signal');
        return {
          id: 'real',
          object: 'chat.completion',
          created: 0,
          model: params.model + '-2026',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from the API' } }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
            prompt_tokens_details: { cached_tokens: 4 },
            completion_tokens_details: { reasoning_tokens: 2 },
          },
        } satisfies OpenAIChatCompletion;
      },
    },
  };
  readonly models = { list: () => ['kept'] };
}

/** A hand-written loop as it might ship: the client and tools are parameters. */
async function openAILoop(
  question: string,
  client: FakeOpenAI,
  tools: { getOrder(input: { id: string }): Promise<unknown> },
) {
  const messages: unknown[] = [{ role: 'user', content: question }];
  for (let step = 0; step < 4; step++) {
    const reply = await client.chat.completions.create({ model: 'gpt-test', messages });
    const message = reply.choices[0]!.message as OpenAIChatCompletion['choices'][0]['message'];
    if (!message.tool_calls?.length) return message.content ?? '';
    messages.push(message);
    for (const call of message.tool_calls)
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(await tools.getOrder(JSON.parse(call.function.arguments))),
      });
  }
  return 'gave up';
}
const realTools = {
  async getOrder({ id }: { id: string }) {
    throw Error('real tool ran for ' + id);
  },
};
function openAIAgent(client: FakeOpenAI) {
  return defineAdapter<string, string>({
    name: 'loop',
    capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true, live: true },
    execute: (question, ctx: ExecutionContext) =>
      openAILoop(
        question,
        wrapOpenAI(client, ctx, { pricing: { perMillionInput: 1, perMillionOutput: 2, reference: 'fixture' } }),
        controlledTools(ctx, realTools),
      ),
  });
}

describe('wrapOpenAI', () => {
  test('mock mode scripts OpenAI-shaped replies and never calls the API', async () => {
    const client = new FakeOpenAI();
    const env = createEnvironment();
    env.tools.mock('getOrder', { status: 'shipped' });
    env.model.respondWithToolCall('getOrder', { id: 'ORD-1' }).respondWithText('It shipped.');
    const record = await runAgent(openAIAgent(client), { input: 'Where is ORD-1?' }, env);
    expect(record.output).toBe('It shipped.');
    expect(client.calls).toBe(0);
    expect(record.metrics).toMatchObject({ modelCalls: 2, toolCalls: 1 });
    expect(record.events.find((e) => e.type === 'model.requested')).toMatchObject({
      input: { model: 'gpt-test', tools: [] },
    });
  });

  test('live mode calls the real method with its own this, and records usage', async () => {
    const client = new FakeOpenAI();
    const record = await runAgent(openAIAgent(client), { input: 'hi', mode: 'live' }, createEnvironment());
    expect(record.output).toBe('from the API');
    expect(client.calls).toBe(1);
    expect(record.metrics).toMatchObject({
      tokens: 15,
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 4,
      reasoningTokens: 2,
      cost: 0.00002,
    });
  });

  test('a cached or reasoning count above its total is dropped, not failed', async () => {
    const client = new FakeOpenAI();
    const create = client.chat.completions.create;
    client.chat.completions.create = async function (this: { owner: FakeOpenAI }, ...args: Parameters<typeof create>) {
      const reply = await create.apply(this, args);
      reply.usage = {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        prompt_tokens_details: { cached_tokens: 12 },
        completion_tokens_details: { reasoning_tokens: 9 },
      };
      return reply;
    };
    const record = await runAgent(openAIAgent(client), { input: 'hi', mode: 'live' }, createEnvironment());
    expect(record.status).toBe('completed');
    expect(record.metrics).toMatchObject({ tokens: 15, inputTokens: 10, outputTokens: 5 });
    expect(record.metrics.cachedTokens).toBeUndefined();
    expect(record.metrics.reasoningTokens).toBeUndefined();
  });

  test('leaves the rest of the client alone and rejects streaming', async () => {
    const client = new FakeOpenAI();
    const env = createEnvironment();
    const agent = defineAdapter<string, unknown>({
      name: 'stream',
      capabilities: { tools: 'unavailable', models: 'complete' },
      async execute(_input, ctx) {
        const wrapped = wrapOpenAI(client, ctx);
        expect(wrapped.models.list()).toEqual(['kept']);
        return wrapped.chat.completions.create({ model: 'm', messages: [], stream: true } as never);
      },
    });
    await expect(runAgent(agent, { input: 'x' }, env)).rejects.toThrow('Streaming is unsupported');
  });
});

describe('wrapAnthropic', () => {
  test('mock mode returns Anthropic-shaped tool_use and text blocks', async () => {
    const seen: AnthropicMessage[] = [];
    const client = {
      messages: {
        async create(_params: unknown): Promise<AnthropicMessage> {
          throw Error('API called in mock mode');
        },
      },
    };
    const agent = defineAdapter<string, string>({
      name: 'claude-loop',
      capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true },
      async execute(question, ctx) {
        const claude = wrapAnthropic(client, ctx);
        const tools = controlledTools(ctx, realTools);
        let reply = await claude.messages.create({
          model: 'claude-test',
          max_tokens: 100,
          messages: [{ role: 'user', content: question }],
        } as never);
        seen.push(reply);
        const use = reply.content.find((b) => b.type === 'tool_use') as unknown as { input: { id: string } };
        await tools.getOrder(use.input);
        reply = await claude.messages.create({ model: 'claude-test', max_tokens: 100, messages: [] } as never);
        seen.push(reply);
        return (reply.content[0] as { text: string }).text;
      },
    });
    const env = createEnvironment();
    env.tools.mock('getOrder', { status: 'shipped' });
    env.model.respondWithToolCall('getOrder', { id: 'ORD-9' }).respondWithText('Shipped.');
    const record = await runAgent(agent, { input: 'Where is ORD-9?' }, env);
    expect(record.output).toBe('Shipped.');
    expect(seen.map((m) => m.stop_reason)).toEqual(['tool_use', 'end_turn']);
    expect(seen[0]!.content[0]).toMatchObject({ type: 'tool_use', name: 'getOrder', input: { id: 'ORD-9' } });
  });
});

/** An adapter that makes one wrapped call and returns the reply, for checking reply handling. */
function singleCall(call: (ctx: ExecutionContext) => Promise<unknown>) {
  return defineAdapter<string, unknown>({
    name: 'single',
    capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true, live: true },
    execute: (_input, ctx) => call(ctx),
  });
}
function openAIReply(message: Partial<OpenAIChatCompletion['choices'][0]['message']>): OpenAIChatCompletion {
  return {
    id: 'r',
    object: 'chat.completion',
    created: 0,
    model: 'gpt-test',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: null, ...message } }],
  };
}

describe('wrapped replies', () => {
  test('an OpenAI refusal fails the call and says so', async () => {
    const client = {
      chat: { completions: { create: async (_params: unknown) => openAIReply({ refusal: 'not allowed' }) } },
    };
    const agent = singleCall((ctx) => wrapOpenAI(client, ctx).chat.completions.create({ model: 'm', messages: [] }));
    await expect(runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment())).rejects.toThrow(
      'The model refused: not allowed',
    );
  });

  test('a blank reply with no tool calls fails the call', async () => {
    const client = { chat: { completions: { create: async (_params: unknown) => openAIReply({ content: '  ' }) } } };
    const agent = singleCall((ctx) => wrapOpenAI(client, ctx).chat.completions.create({ model: 'm', messages: [] }));
    await expect(runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment())).rejects.toThrow(
      'The model returned no text and no tool calls.',
    );
  });

  test('mock OpenAI replies carry zero usage, so code that reads it keeps working', async () => {
    const client = new FakeOpenAI();
    const env = createEnvironment();
    env.model.respondWithText('hi');
    const agent = singleCall((ctx) => wrapOpenAI(client, ctx).chat.completions.create({ model: 'm', messages: [] }));
    const record = await runAgent(agent, { input: 'x' }, env);
    expect((record.output as OpenAIChatCompletion).usage).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    });
  });

  test('scripted breakdowns reach the application in the provider format', async () => {
    const client = new FakeOpenAI();
    const env = createEnvironment();
    env.model.respondWithText('hi', { inputTokens: 10, outputTokens: 4, cachedTokens: 3, reasoningTokens: 0 });
    const agent = singleCall((ctx) => wrapOpenAI(client, ctx).chat.completions.create({ model: 'm', messages: [] }));
    const record = await runAgent(agent, { input: 'x' }, env);
    expect((record.output as OpenAIChatCompletion).usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 4,
      total_tokens: 14,
      prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens_details: { reasoning_tokens: 0 },
    });
  });

  test("the caller's own abort signal still reaches the API", async () => {
    let seen: AbortSignal | undefined;
    const client = {
      chat: {
        completions: {
          create: async (_params: unknown, options?: { signal?: AbortSignal }) => {
            seen = options?.signal;
            return openAIReply({ content: 'ok' });
          },
        },
      },
    };
    const own = new AbortController();
    own.abort();
    const agent = singleCall((ctx) =>
      wrapOpenAI(client, ctx).chat.completions.create({ model: 'm', messages: [] }, { signal: own.signal }),
    );
    await runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment());
    expect(seen?.aborted).toBe(true);
  });

  test('Anthropic prompt-cache tokens count as input', async () => {
    const client = {
      messages: {
        create: async (_params: unknown): Promise<AnthropicMessage> => ({
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 1000,
          },
        }),
      },
    };
    const pricing = { perMillionInput: 1, perMillionOutput: 2, reference: 'fixture' };
    const agent = singleCall((ctx) =>
      wrapAnthropic(client, ctx, { pricing }).messages.create({ model: 'claude-test', max_tokens: 10, messages: [] }),
    );
    const record = await runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment());
    expect(record.metrics).toMatchObject({
      tokens: 1115,
      inputTokens: 1110,
      outputTokens: 5,
      cachedTokens: 1000,
      cost: (1110 + 10) / 1e6,
    });
  });

  test('an Anthropic refusal fails the call and says so', async () => {
    const client = {
      messages: {
        create: async (_params: unknown): Promise<AnthropicMessage> => ({
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          content: [],
          stop_reason: 'refusal',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        }),
      },
    };
    const agent = singleCall((ctx) =>
      wrapAnthropic(client, ctx).messages.create({ model: 'claude-test', max_tokens: 10, messages: [] }),
    );
    await expect(runAgent(agent, { input: 'x', mode: 'live' }, createEnvironment())).rejects.toThrow(
      'The model refused',
    );
  });

  test('Anthropic rejects streaming', async () => {
    const client = { messages: { create: async (_params: unknown) => ({}) } };
    const agent = singleCall((ctx) =>
      wrapAnthropic(client, ctx).messages.create({ model: 'claude-test', max_tokens: 10, messages: [], stream: true }),
    );
    await expect(runAgent(agent, { input: 'x' }, createEnvironment())).rejects.toThrow('Streaming is unsupported');
  });
});
