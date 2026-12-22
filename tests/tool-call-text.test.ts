import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider';
import { MockLanguageModelV3 } from 'ai/test';
import { describe, expect, test } from 'vitest';
import { AiSession } from '../src/ai.js';
import { wrapAnthropic, type AnthropicMessage } from '../src/anthropic.js';
import { createEnvironment, defineAdapter, runAgent, type Execution, type ExecutionContext } from '../src/core.js';
import { wrapOpenAI, type OpenAIChatCompletion } from '../src/openai.js';

const calls = [{ name: 'deleteAll', input: { sure: true } }];

function openAIReply(content: string | null): OpenAIChatCompletion {
  const tool_calls = [
    { id: 'c', type: 'function' as const, function: { name: 'deleteAll', arguments: '{"sure":true}' } },
  ];
  return {
    id: 'r',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content, tool_calls } }],
  };
}
function anthropicReply(text: string): AnthropicMessage {
  return {
    id: 'r',
    type: 'message',
    role: 'assistant',
    model: 'm',
    content: [
      { type: 'text', text },
      { type: 'tool_use', id: 't', name: 'deleteAll', input: { sure: true } },
    ],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}
function aiReply(text: string): LanguageModelV3GenerateResult {
  return {
    content: [
      { type: 'text', text },
      { type: 'tool-call', toolCallId: 't', toolName: 'deleteAll', input: '{"sure":true}' },
    ],
    finishReason: { unified: 'tool-calls', raw: undefined },
    warnings: [],
    usage: {
      inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 1, text: undefined, reasoning: undefined },
    },
  };
}

/** One model call through each adapter. `text` is what the provider sends; the output is the reply the agent got. */
const adapters: Record<string, (text: string, ctx: ExecutionContext) => Promise<unknown>> = {
  wrapOpenAI: async (text, ctx) => {
    const client = {
      chat: { completions: { create: async (_params: object): Promise<OpenAIChatCompletion> => openAIReply(text) } },
    };
    const reply = await wrapOpenAI(client, ctx).chat.completions.create({ model: 'm', messages: [] });
    const { content, tool_calls } = reply.choices[0]!.message;
    return [content, tool_calls![0]!.function.name];
  },
  wrapAnthropic: async (text, ctx) => {
    const client = { messages: { create: async (_params: object): Promise<AnthropicMessage> => anthropicReply(text) } };
    const { content } = await wrapAnthropic(client, ctx).messages.create({ model: 'm', messages: [] });
    return content.map((block) => ('text' in block ? block.text : block.name));
  },
  AiSession: async (text, ctx) => {
    const session = new AiSession(ctx, { live: new MockLanguageModelV3({ doGenerate: async () => aiReply(text) }) });
    session.tools({ deleteAll: { inputSchema: undefined } } as never);
    const { content } = await session.model.doGenerate({ prompt: [] });
    return content.map((part) => (part.type === 'text' ? part.text : (part as { toolName: string }).toolName));
  },
};
const response = (record: Execution) => record.events.find((e) => e.type === 'model.responded')?.result;

describe.each(Object.entries(adapters))('%s', (name, call) => {
  const agent = defineAdapter<string, unknown>({
    name,
    capabilities: { tools: 'complete', models: 'complete', interceptModels: true, live: true },
    execute: call,
  });

  test('records the text a provider sends next to a tool call', async () => {
    const record = await runAgent(agent, { input: 'I will delete everything now.', mode: 'live' });
    expect(record.error).toBeUndefined();
    expect(response(record)).toEqual({ type: 'tool_calls', text: 'I will delete everything now.', calls });
  });

  test('leaves blank text out', async () => {
    const record = await runAgent(agent, { input: ' \n', mode: 'live' });
    expect(response(record)).toEqual({ type: 'tool_calls', calls });
  });

  test('gives the agent a scripted text before the calls', async () => {
    const env = createEnvironment();
    env.model.respond({ type: 'tool_calls', text: 'Deleting.', calls });
    const record = await runAgent(agent, { input: 'unused' }, env);
    expect(record.output).toEqual(['Deleting.', 'deleteAll']);
  });
});

test('an OpenAI reply without text stays null for the agent', async () => {
  const env = createEnvironment();
  env.model.respond({ type: 'tool_calls', calls });
  const agent = defineAdapter<string, unknown>({
    name: 'openai',
    capabilities: { tools: 'complete', models: 'complete', interceptModels: true },
    execute: adapters.wrapOpenAI!,
  });
  expect((await runAgent(agent, { input: 'unused' }, env)).output).toEqual([null, 'deleteAll']);
});
