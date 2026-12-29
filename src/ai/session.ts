// The two pieces every AI SDK adapter needs: a LanguageModelV3 whose calls go through
// ctx.callModel, and tools whose calls go through ctx.callTool. They share one session, so a tool
// failure stops the model loop and fails the run instead of being handed back to the model.
import { randomUUID } from 'node:crypto';
import { toolOptions } from './intercept.js';
import { asSchema, type ToolSet, type ToolExecutionOptions } from 'ai';
import type { LanguageModelV3, LanguageModelV3GenerateResult } from '@ai-sdk/provider';
import type { ExecutionContext, ModelResponse, Usage } from '../core.js';
import { ModelInterruptedError, partOf, replyText, toolCallReply, toolCalls } from '../internal.js';
import { estimate, type Pricing } from '../sdk/route.js';

export type { Pricing } from '../sdk/route.js';
export interface SessionOptions {
  /** The provider model for live mode. Mock mode never calls it. */
  live?: LanguageModelV3;
  /** Enables cost estimates from the provider's token counts. */
  pricing?: Pricing;
}
/** Checks tool arguments before a tool runs. */
type Validate = (value: unknown) => Promise<boolean>;

function normalized(reply: LanguageModelV3GenerateResult, ctx: ExecutionContext, pricing?: Pricing) {
  const usage: Usage = estimate(reply.usage.inputTokens.total, reply.usage.outputTokens.total, pricing);
  const cacheRead = partOf(reply.usage.inputTokens.cacheRead, reply.usage.inputTokens.total);
  const reasoning = partOf(reply.usage.outputTokens.reasoning, reply.usage.outputTokens.total);
  if (cacheRead !== undefined) usage.cachedTokens = cacheRead;
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  if (reply.response?.modelId) usage.model = reply.response.modelId;
  return {
    usage,
    get result(): ModelResponse {
      // Inspect content only after usage is captured, even if the provider broke its contract.
      const content = Array.isArray(reply.content) ? reply.content : undefined;
      if (
        content?.some((part) => part?.type === 'tool-result' || (part?.type === 'tool-call' && part.providerExecuted))
      )
        ctx.unrecorded?.('tools');
      if (!['stop', 'tool-calls'].includes(reply.finishReason.unified))
        throw new ModelInterruptedError('Model interrupted: ' + reply.finishReason.unified);
      if (!content) throw Error('Expected AI SDK response content to be an array.');
      const calls = content
        .filter((c) => c.type === 'tool-call')
        .map((c) => {
          if (c.providerExecuted) throw Error('Provider-executed tools are unsupported.');
          return { name: c.toolName, input: JSON.parse(c.input) };
        });
      const text = content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('');
      return calls.length ? toolCallReply(calls, text) : { type: 'text', text };
    },
  };
}
function scripted(response: ModelResponse, usage: Readonly<Usage>): LanguageModelV3GenerateResult {
  const calls = toolCalls(response);
  const text = replyText(response);
  return {
    content: [
      ...(text === undefined ? [] : [{ type: 'text' as const, text }]),
      ...calls.map((c) => ({
        type: 'tool-call' as const,
        toolCallId: randomUUID(),
        toolName: c.name,
        input: JSON.stringify(c.input),
      })),
    ],
    finishReason: { unified: calls.length ? 'tool-calls' : 'stop', raw: undefined },
    warnings: [],
    usage: {
      inputTokens: {
        total: usage.inputTokens,
        noCache: undefined,
        cacheRead: usage.cachedTokens,
        cacheWrite: undefined,
      },
      outputTokens: { total: usage.outputTokens, text: undefined, reasoning: usage.reasoningTokens },
    },
  };
}
/**
 * A validator for a tool's input schema: Zod and Standard Schema validate, as does a `jsonSchema()`
 * given a `validate` function. A plain JSON Schema has no validator, as in the AI SDK itself.
 */
function validator(schema: unknown): Validate | undefined {
  if (!schema) return undefined;
  const validate = asSchema(schema as Parameters<typeof asSchema>[0]).validate;
  return validate ? async (value) => (await validate(value)).success : undefined;
}

/** One agent run's Circuit-controlled model and tools. Make one per `execute` call. */
export class AiSession {
  private readonly errors: unknown[] = [];
  /** Tool names, with a schema when it can check arguments. */
  private readonly known = new Map<string, Validate | undefined>();
  /** A model whose every call goes through `ctx.callModel`: scripted in mock mode, `live` in live mode. */
  readonly model: LanguageModelV3;

  constructor(
    private readonly ctx: ExecutionContext,
    private readonly options: SessionOptions = {},
  ) {
    this.model = this.createModel();
  }

  /**
   * Your own AI SDK tools, with each `execute` replaced by `ctx.callTool`. Descriptions and input
   * schemas stay, so the model sees the same tools. In mock mode results come from `tools.mock`;
   * in live mode from `tools.intercept` (see `interceptOwnTools`). A failed call fails the run.
   */
  tools<T extends ToolSet>(tools: T): T {
    return Object.fromEntries(
      Object.entries(tools).map(([name, definition]) => {
        this.known.set(name, validator(definition.inputSchema));
        return [
          name,
          {
            ...definition,
            execute: (args: unknown, options: ToolExecutionOptions) =>
              toolOptions.run(options, () => this.callTool(name, args)),
          },
        ];
      }),
    ) as unknown as T;
  }

  /**
   * Throws the first tool failure, if any. Call it after the agent returns or throws: a failed
   * tool is the cause of whatever the agent did next.
   */
  rethrow() {
    if (this.errors.length) throw this.errors[0];
  }

  private async callTool(name: string, args: unknown) {
    try {
      return await this.ctx.callTool(name, args, this.ctx.lastModelEventId);
    } catch (error) {
      this.errors.push(error);
      throw error;
    }
  }

  private createModel(): LanguageModelV3 {
    const { ctx, options } = this;
    const live = options.live;
    return {
      specificationVersion: 'v3',
      provider: 'circuit',
      modelId: live?.modelId ?? 'scripted',
      supportedUrls: {},
      doStream: async () => {
        throw Error('Streaming is unsupported by this adapter.');
      },
      doGenerate: async (request) => {
        this.rethrow();
        let original: LanguageModelV3GenerateResult | undefined;
        let usage: Readonly<Usage> = {};
        const response = await ctx.callModel(
          {
            messages: request.prompt.map((m) => ({
              role: m.role,
              content:
                typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : p.type)),
            })),
          },
          async (signal) => {
            if (!live) throw Error('Explicit provider required.');
            original = await live.doGenerate({ ...request, abortSignal: signal });
            return normalized(original, ctx, options.pricing);
          },
          (value) => {
            usage = value;
          },
        );
        for (const call of toolCalls(response)) {
          if (!this.known.has(call.name))
            throw Error('Unknown tool ' + call.name + '. Pass every tool through tools() so Circuit knows it.');
          const validate = this.known.get(call.name);
          if (validate && !(await validate(call.input))) throw Error('Invalid arguments for tool ' + call.name);
        }
        return original ?? scripted(response, usage);
      },
    };
  }
}
