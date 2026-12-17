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
      async create(this: { owner: FakeOpenAI }, params: { model: string; messages: unknown[]; stream?: boolean }, options?: { signal?: AbortSignal }) {
        this.owner.calls++;
        if (!options?.signal) throw Error('no signal');
        return {
          id: 'real',
          object: 'chat.completion',
          created: 0,
          model: params.model + '-2026',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from the API' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        } satisfies OpenAIChatCompletion;
      },
    },
  };
  readonly models = { list: () => ['kept'] };
}

/** A hand-written loop as it might ship: the client and tools are parameters. */
async function openAILoop(question: string, client: FakeOpenAI, tools: { getOrder(input: { id: string }): Promise<unknown> }) {
  const messages: unknown[] = [{ role: 'user', content: question }];
  for (let step = 0; step < 4; step++) {
    const reply = await client.chat.completions.create({ model: 'gpt-test', messages });
    const message = reply.choices[0]!.message as OpenAIChatCompletion['choices'][0]['message'];
    if (!message.tool_calls?.length) return message.content ?? '';
    messages.push(message);
    for (const call of message.tool_calls)
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(await tools.getOrder(JSON.parse(call.function.arguments))) });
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
      openAILoop(question, wrapOpenAI(client, ctx, { pricing: { perMillionInput: 1, perMillionOutput: 2, reference: 'fixture' } }), controlledTools(ctx, realTools)),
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
    expect(record.metrics).toMatchObject({ tokens: 15, cost: 0.00002 });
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
        let reply = await claude.messages.create({ model: 'claude-test', max_tokens: 100, messages: [{ role: 'user', content: question }] } as never);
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
