import { randomUUID } from 'node:crypto';
import { ToolLoopAgent, stepCountIs, tool, type ToolSet } from 'ai';
import type { LanguageModelV3, LanguageModelV3GenerateResult } from '@ai-sdk/provider';
import { z } from 'zod';
import { defineAdapter, fingerprint, type ModelResponse, type Usage } from './core.js';

export interface AIOptions {
  model?: LanguageModelV3;
  instructions?: string;
  tools?: Record<string, z.ZodType<Record<string, unknown>>>;
  maxSteps?: number;
  /** Guaranteed maximum cost of each provider call, in the run currency. */
  maxModelCallCost?: number;
  temperature?: number;
  seed?: number;
  pricing?: { perMillionInput: number; perMillionOutput: number; reference: string };
}
function normalized(reply: LanguageModelV3GenerateResult, pricing?: AIOptions['pricing']) {
  if (!['stop', 'tool-calls'].includes(reply.finishReason.unified))
    throw Error('Model interrupted: ' + reply.finishReason.unified);
  const calls = reply.content
    .filter((c) => c.type === 'tool-call')
    .map((c) => {
      if (c.providerExecuted) throw Error('Provider-executed tools are unsupported.');
      return { name: c.toolName, input: JSON.parse(c.input) };
    });
  const result: ModelResponse = calls.length
    ? { type: 'tool_calls', calls }
    : {
        type: 'text',
        text: reply.content
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join(''),
      };
  const input = reply.usage.inputTokens.total,
    output = reply.usage.outputTokens.total;
  const usage: Usage = {};
  if (input !== undefined && output !== undefined) {
    usage.tokens = input + output;
    if (pricing) {
      usage.cost = (input * pricing.perMillionInput + output * pricing.perMillionOutput) / 1e6;
      usage.source = 'estimate';
      usage.pricing = pricing.reference;
    }
  }
  if (reply.response?.modelId) usage.model = reply.response.modelId;
  return { result, usage };
}
function scripted(response: ModelResponse): LanguageModelV3GenerateResult {
  const calls =
    response.type === 'tool_calls' ? response.calls : response.type === 'tool_call' ? [response] : [];
  return {
    content:
      response.type === 'text'
        ? [{ type: 'text', text: response.text }]
        : calls.map((c) => ({
            type: 'tool-call',
            toolCallId: randomUUID(),
            toolName: c.name,
            input: JSON.stringify(c.input),
          })),
    finishReason: { unified: calls.length ? 'tool-calls' : 'stop', raw: undefined },
    warnings: [],
    usage: {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    },
  };
}
/** AI SDK 6 non-streaming ToolLoopAgent with controlled local tools. */
export function aiAgent(options: AIOptions = {}) {
  const maxSteps = z
    .int()
    .positive()
    .parse(options.maxSteps ?? 8);
  const schemas = options.tools ?? {},
    live = options.model;
  const toolDefinitions = Object.fromEntries(
    Object.entries(schemas).map(([key, schema]) => [key, { ...z.toJSONSchema(schema) }]),
  );
  return defineAdapter<string, string>({
    name: 'ai-sdk/ToolLoopAgent',
    maxModelCallCost: options.maxModelCallCost,
    capabilities: {
      tools: 'complete',
      models: 'complete',
      messages: 'partial',
      interceptModels: true,
      interceptTools: true,
      streaming: false,
      conversation: true,
      usage: 'partial',
      cancellation: true,
      live: !!live,
    },
    metadata: {
      tools: Object.keys(schemas),
      toolDefinitions,
      requestedModel: live?.modelId ?? null,
      agentHash: fingerprint({ maxSteps, toolDefinitions }),
      promptHash: options.instructions ? fingerprint(options.instructions) : null,
      seed: options.seed ?? null,
      sampling: options.temperature === undefined ? null : { temperature: options.temperature },
    },
    async execute(input, ctx) {
      const errors: unknown[] = [];
      const tools: ToolSet = Object.fromEntries(
        Object.entries(schemas).map(([name, schema]) => [
          name,
          tool({
            inputSchema: schema,
            execute: async (args) => {
              try {
                return await ctx.callTool(name, args, ctx.lastModelEventId);
              } catch (error) {
                errors.push(error);
                throw error;
              }
            },
          }),
        ]),
      );
      const model: LanguageModelV3 = {
        specificationVersion: 'v3',
        provider: 'circuit',
        modelId: live?.modelId ?? 'scripted',
        supportedUrls: {},
        async doStream() {
          throw Error('Streaming is unsupported by this adapter.');
        },
        async doGenerate(request) {
          if (errors.length) throw errors[0];
          let original: LanguageModelV3GenerateResult | undefined;
          const response = await ctx.callModel(
            {
              messages: request.prompt.map((m) => ({
                role: m.role,
                content:
                  typeof m.content === 'string'
                    ? m.content
                    : m.content.map((p) => (p.type === 'text' ? p.text : p.type)),
              })),
            },
            async (signal) => {
              if (!live) throw Error('Explicit provider required.');
              original = await live.doGenerate({ ...request, abortSignal: signal });
              return normalized(original, options.pricing);
            },
          );
          for (const call of response.type === 'tool_calls'
            ? response.calls
            : response.type === 'tool_call'
              ? [response]
              : []) {
            if (!Object.hasOwn(schemas, call.name)) throw Error('Unknown tool ' + call.name);
            if (!schemas[call.name]!.safeParse(call.input).success)
              throw Error('Invalid arguments for tool ' + call.name);
          }
          return original ?? scripted(response);
        },
      };
      const agent = new ToolLoopAgent({
        model,
        tools,
        instructions: options.instructions,
        maxRetries: 0,
        temperature: options.temperature,
        seed: options.seed,
        stopWhen: stepCountIs(maxSteps),
      });
      const messages = [
        ...ctx.history.map((m) => ({ role: m.role, content: z.string().parse(m.content) })),
        { role: 'user' as const, content: input },
      ];
      ctx.observe({ type: 'message', message: { role: 'user', content: input } });
      const result = await agent.generate({ messages, abortSignal: ctx.signal });
      if (errors.length) throw errors[0];
      if (result.finishReason === 'tool-calls') throw Error('Maximum steps reached without a final answer.');
      if (!result.text.trim()) throw Error('Empty final output.');
      ctx.observe({ type: 'message', message: { role: 'assistant', content: result.text } });
      return result.text;
    },
  });
}
