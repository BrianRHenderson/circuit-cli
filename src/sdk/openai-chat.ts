// OpenAI Chat Completions: how Circuit reads a completion, and makes one from a scripted response.
import { randomUUID } from 'node:crypto';
import type { ModelResponse, Usage } from '../core.js';
import { ModelInterruptedError, replyText, toolCallReply, toolCalls } from '../internal.js';
import { openAIUsage } from './openai-usage.js';
import { requireText, type Pricing, type ProviderCall } from './route.js';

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
export interface OpenAIChatParams {
  model: string;
  messages: unknown[];
  tools?: { type?: string; function?: { name: string } }[];
  stream?: boolean | null;
  [key: string]: unknown;
}
function normalize(reply: OpenAIChatCompletion, pricing?: Pricing) {
  const usage = openAIUsage(
    {
      input: reply.usage?.prompt_tokens,
      output: reply.usage?.completion_tokens,
      total: reply.usage?.total_tokens,
      cached: reply.usage?.prompt_tokens_details?.cached_tokens,
      reasoning: reply.usage?.completion_tokens_details?.reasoning_tokens,
    },
    reply.model,
    pricing,
  );
  return {
    usage,
    get result(): ModelResponse {
      const choice = reply.choices[0];
      if (!choice) throw Error('OpenAI returned no choices.');
      if (!['stop', 'tool_calls'].includes(choice.finish_reason))
        throw new ModelInterruptedError('Model interrupted: ' + choice.finish_reason);
      const calls = (choice.message.tool_calls ?? []).map((c) => ({
        name: c.function.name,
        input: JSON.parse(c.function.arguments || '{}') as Record<string, unknown>,
      }));
      return calls.length
        ? toolCallReply(calls, choice.message.content ?? '')
        : { type: 'text', text: requireText(choice.message.content ?? '', choice.message.refusal) };
    },
  };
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
      ...(usage.reasoningTokens !== undefined && {
        completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
      }),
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

/** One `chat.completions.create` call, except for how it is sent. */
export function chatCall(
  params: OpenAIChatParams,
  pricing?: Pricing,
): Omit<ProviderCall<OpenAIChatCompletion>, 'send'> {
  return {
    input: {
      model: params.model,
      messages: params.messages,
      tools: (params.tools ?? []).flatMap((t) => (t.function ? [t.function.name] : [])),
    },
    normalize: (reply) => normalize(reply, pricing),
    synthesize: (response, usage) => synthesize(response, params.model, usage),
  };
}
