// Judges on Anthropic's Messages API (Claude).
import { z } from 'zod';
import type { Evaluator } from '../evaluation.js';
import { postJSON, trimTrailingSlashes } from './http.js';
import { modelEvaluator, parseGeneration, type StructuredModel, type TransportReply } from './model.js';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export interface AnthropicEvaluatorOptions {
  /** Required for api.anthropic.com. Optional when `baseURL` points at a gateway that needs no key. */
  apiKey?: string;
  /** A Claude model ID, such as `claude-opus-5-5`. */
  model: string;
  /** The API root, without `/v1`. Default `https://api.anthropic.com`. */
  baseURL?: string;
  /** Most tokens one judge reply may use, thinking included. Default 16000. */
  maxTokens?: number;
  /** How much the model thinks before it answers. Unset uses the model's default. */
  effort?: (typeof efforts)[number];
  fetch?: typeof fetch;
  /** Milliseconds. Default 120000, since Claude models think before they answer. */
  timeout?: number;
  /** The highest cost of one call, which is what each call counts as in a `runBudget`. */
  maxModelCallCost?: number;
}

/** The Messages API version Circuit's requests are written for. */
const apiVersion = '2026-10-21';

const count = z.int().nonnegative();
const messageSchema = z.object({
  model: z.string().trim().min(1),
  stop_reason: z.string().nullish(),
  stop_details: z.object({ category: z.string().nullish() }).nullish(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z
    .object({
      input_tokens: count,
      output_tokens: count,
      cache_creation_input_tokens: count.nullish(),
      cache_read_input_tokens: count.nullish(),
    })
    .optional(),
});
type Message = z.infer<typeof messageSchema>;

function tokenUsage(usage: NonNullable<Message['usage']>) {
  const inputTokens =
    usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  return {
    tokens: inputTokens + usage.output_tokens,
    inputTokens,
    outputTokens: usage.output_tokens,
    ...(usage.cache_read_input_tokens != null && { cachedTokens: usage.cache_read_input_tokens }),
  };
}

/** Reads a reply. Claude may think first; only the text blocks hold the verdict. */
function readReply(message: Message, maxTokens: number): TransportReply {
  const interruption =
    message.stop_reason === 'max_tokens'
      ? `The judge reply used all ${maxTokens} tokens before it finished. Raise maxTokens.`
      : message.stop_reason !== undefined && !['end_turn', 'refusal'].includes(message.stop_reason ?? '')
        ? 'Judge reply interrupted: ' + message.stop_reason
        : undefined;
  const category = message.stop_details?.category;
  const text = message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
  return {
    model: message.model,
    ...(interruption
      ? { interruption }
      : message.stop_reason === 'refusal'
        ? { refusal: 'The judge model declined to answer' + (category ? ` (${category}).` : '.') }
        : { text }),
    ...(message.usage ? tokenUsage(message.usage) : {}),
  };
}

/** A client for Anthropic's Messages API that asks for JSON in a given shape. */
export function anthropicModel(
  options: Omit<AnthropicEvaluatorOptions, 'maxModelCallCost' | 'effort'> & { effort?: string },
): StructuredModel {
  if (!options.model || (!options.apiKey && !options.baseURL)) throw Error('Configure a model and API key explicitly.');
  const maxTokens = z
    .int()
    .positive()
    .parse(options.maxTokens ?? 16000);
  const effort = z.enum(efforts).optional().parse(options.effort);
  const url = trimTrailingSlashes(options.baseURL ?? 'https://api.anthropic.com') + '/v1/messages';
  return async (prompt, call) => {
    const reply = await postJSON({
      url,
      fetch: options.fetch,
      timeout: options.timeout ?? 120000,
      signal: call?.signal,
      headers: {
        'anthropic-version': apiVersion,
        ...(options.apiKey ? { 'x-api-key': options.apiKey } : {}),
      },
      body: {
        model: options.model,
        max_tokens: maxTokens,
        system: prompt.system,
        messages: [{ role: 'user', content: prompt.user }],
        output_config: {
          ...(effort ? { effort } : {}),
          format: { type: 'json_schema', schema: prompt.schema },
        },
      },
    });
    return readReply(
      parseGeneration(messageSchema, reply, [
        'input_tokens',
        'output_tokens',
        'cache_creation_input_tokens',
        'cache_read_input_tokens',
      ]),
      maxTokens,
    );
  };
}

export function anthropicEvaluator(options: AnthropicEvaluatorOptions): Evaluator {
  return modelEvaluator(
    { provider: 'anthropic', model: options.model },
    anthropicModel(options),
    options.maxModelCallCost,
    options,
  );
}
