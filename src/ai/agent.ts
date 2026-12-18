// aiAgent: a ToolLoopAgent built from tool schemas alone, for tests that script every tool.
import { ToolLoopAgent, stepCountIs, tool, type ToolSet } from 'ai';
import type { LanguageModelV3 } from '@ai-sdk/provider';
import { z } from 'zod';
import { fingerprint } from '../core.js';
import type { Pricing } from './session.js';
import { wrapAiAgent } from './wrap.js';

export interface AIOptions {
  model?: LanguageModelV3;
  instructions?: string;
  tools?: Record<string, z.ZodType<Record<string, unknown>>>;
  maxSteps?: number;
  /** Guaranteed maximum cost of each provider call, in the run currency. */
  maxModelCallCost?: number;
  temperature?: number;
  seed?: number;
  pricing?: Pricing;
}

/** AI SDK 6 non-streaming ToolLoopAgent with controlled local tools. */
export function aiAgent(options: AIOptions = {}) {
  const maxSteps = z
    .int()
    .positive()
    .parse(options.maxSteps ?? 8);
  const schemas = options.tools ?? {};
  const toolDefinitions = Object.fromEntries(
    Object.entries(schemas).map(([key, schema]) => [key, { ...z.toJSONSchema(schema) }]),
  );
  // Tools with schemas only; the session supplies execute.
  const declared: ToolSet = Object.fromEntries(
    Object.entries(schemas).map(([name, schema]) => [name, tool({ inputSchema: schema })]),
  );
  const adapter = wrapAiAgent<string, string>({
    name: 'ai-sdk/ToolLoopAgent',
    live: options.model,
    pricing: options.pricing,
    maxModelCallCost: options.maxModelCallCost,
    agentHash: fingerprint({ maxSteps, toolDefinitions }),
    async run(input, { model, tools, history, signal }) {
      const agent = new ToolLoopAgent({
        model,
        tools: tools(declared),
        instructions: options.instructions,
        maxRetries: 0,
        temperature: options.temperature,
        seed: options.seed,
        stopWhen: stepCountIs(maxSteps),
      });
      const messages = [
        ...history.map((m) => ({ role: m.role, content: z.string().parse(m.content) })),
        { role: 'user' as const, content: input },
      ];
      const result = await agent.generate({ messages, abortSignal: signal });
      if (result.finishReason === 'tool-calls') throw Error('Maximum steps reached without a final answer.');
      if (!result.text.trim()) throw Error('Empty final output.');
      return result.text;
    },
  });
  return {
    ...adapter,
    metadata: {
      ...adapter.metadata,
      tools: Object.keys(schemas),
      toolDefinitions,
      promptHash: options.instructions ? fingerprint(options.instructions) : null,
      seed: options.seed ?? null,
      sampling: options.temperature === undefined ? null : { temperature: options.temperature },
    },
    async execute(input: string, ctx: Parameters<typeof adapter.execute>[1]) {
      ctx.observe({ type: 'message', message: { role: 'user', content: input } });
      const text = await adapter.execute(input, ctx);
      ctx.observe({ type: 'message', message: { role: 'assistant', content: text } });
      return text;
    },
  };
}
