// OpenAI Chat Completions: client.chat.completions.create, through Circuit.
import { randomUUID } from 'node:crypto';
import type { ExecutionContext, ModelResponse, Usage } from '../core.js';
import { partOf, replyText, toolCallReply, toolCalls } from '../internal.js';
import { callOriginal, estimate, requireText, routeModelCall, withSignal, wrapClient, type Pricing } from './route.js';

/** The parts of an OpenAI chat completion Circuit reads and writes. */
export interface OpenAIChatCompletion {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: {
    index: number;
    finish_reason: string;
    message: {
      role: 'assistant';
      content: string | null;
      refusal?: string | null;
      tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
    };
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
    completion_tokens_details?: { reasoning_tokens?: number | null } | null;
  };
}
interface OpenAIParams {
  model: string;
  messages: unknown[];
  tools?: { type?: string; function?: { name: string } }[];
  stream?: boolean | null;
  [key: string]: unknown;
}
/** Any client with `chat.completions.create`, such as `new OpenAI()` from the `openai` package. */
export interface OpenAILike {
  chat: { completions: { create(params: any, options?: any): any } };
}
export interface WrapOpenAIOptions {
  pricing?: Pricing;
}

const path = ['chat', 'completions', 'create'] as const;

function normalize(reply: OpenAIChatCompletion, pricing?: Pricing) {
  const choice = reply.choices[0];
  if (!choice) throw Error('OpenAI returned no choices.');
  if (!['stop', 'tool_calls'].includes(choice.finish_reason))
    throw Error('Model interrupted: ' + choice.finish_reason);
  const calls = (choice.message.tool_calls ?? []).map((c) => ({
    name: c.function.name,
    input: JSON.parse(c.function.arguments || '{}') as Record<string, unknown>,
  }));
  const result: ModelResponse = calls.length
    ? toolCallReply(calls, choice.message.content ?? '')
    : { type: 'text', text: requireText(choice.message.content ?? '', choice.message.refusal) };
  const usage = reply.usage ? estimate(reply.usage.prompt_tokens, reply.usage.completion_tokens, pricing) : {};
  const cached = partOf(reply.usage?.prompt_tokens_details?.cached_tokens, reply.usage?.prompt_tokens);
  const reasoning = partOf(reply.usage?.completion_tokens_details?.reasoning_tokens, reply.usage?.completion_tokens);
  if (reply.usage?.total_tokens != null) usage.tokens = reply.usage.total_tokens;
  if (cached !== undefined) usage.cachedTokens = cached;
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  if (reply.model) usage.model = reply.model;
  return { result, usage };
}
function synthesize(response: ModelResponse, model: string, usage: Readonly<Usage>): OpenAIChatCompletion {
  const calls = toolCalls(response);
  return {
    id: 'chatcmpl-circuit-' + randomUUID(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    usage: {
      prompt_tokens: usage.inputTokens ?? 0,
      completion_tokens: usage.outputTokens ?? 0,
      total_tokens: usage.tokens ?? 0,
      ...(usage.cachedTokens !== undefined && { prompt_tokens_details: { cached_tokens: usage.cachedTokens } }),
      ...(usage.reasoningTokens !== undefined && { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
    },
    choices: [
      {
        index: 0,
        finish_reason: calls.length ? 'tool_calls' : 'stop',
        message: {
          role: 'assistant',
          content: replyText(response) ?? null,
          refusal: null,
          ...(calls.length
            ? {
                tool_calls: calls.map((c) => ({
                  id: 'call_' + randomUUID().replace(/-/g, ''),
                  type: 'function' as const,
                  function: { name: c.name, arguments: JSON.stringify(c.input) },
                })),
              }
            : {}),
        },
      },
    ],
  };
}

/**
 * The same client, with `chat.completions.create` going through Circuit: scripted replies in
 * mock mode, the real API in live mode. Replies keep OpenAI's shape. Streaming is unsupported.
 * In mock mode, any other method that would send a request fails the execution instead.
 */
export function wrapOpenAI<T extends OpenAILike>(client: T, ctx: ExecutionContext, options: WrapOpenAIOptions = {}): T {
  return wrapClient(client, ctx, 'wrapOpenAI', path, (real) => async (params: OpenAIParams, requestOptions?: { signal?: AbortSignal }) => {
    if (params.stream) throw Error('Streaming is unsupported by wrapOpenAI.');
    return routeModelCall<OpenAIChatCompletion>(ctx, {
      input: {
        model: params.model,
        messages: params.messages,
        tools: (params.tools ?? []).flatMap((t) => (t.function ? [t.function.name] : [])),
      },
      send: (signal) =>
        callOriginal(real, path, params, withSignal(requestOptions, signal)) as Promise<OpenAIChatCompletion>,
      normalize: (reply) => normalize(reply, options.pricing),
      synthesize: (response, usage) => synthesize(response, params.model, usage),
    });
  });
}
