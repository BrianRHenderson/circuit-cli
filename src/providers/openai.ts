// Judges on OpenAI's Chat Completions API, and on servers that speak it (Ollama, gateways).
import { z } from 'zod';
import type { Evaluator } from '../evaluation.js';
import { partOf } from '../internal.js';
import { postJSON, trimTrailingSlashes } from './http.js';
import { modelEvaluator, parseGeneration, type StructuredModel, type TransportReply } from './model.js';

export interface OpenAIEvaluatorOptions {
  /** Required for api.openai.com. Optional when `baseURL` points at a server that needs no key. */
  apiKey?: string;
  model: string;
  /** An OpenAI-compatible API root. Default `https://api.openai.com/v1`. */
  baseURL?: string;
  /** Recorded as the evaluator's provider. Default `openai`. */
  provider?: string;
  fetch?: typeof fetch;
  timeout?: number;
  /** From 0 to 2. Lower values vary less between calls. Some reasoning models accept only their default. */
  temperature?: number;
  /**
   * How much the model reasons before it answers, sent as `reasoning_effort`. The values depend on the
   * model, such as `none`, `low`, `medium` or `high`. Unset uses the model's default.
   */
  effort?: string;
  /** The highest cost of one call, which is what each call counts as in a `runBudget`. */
  maxModelCallCost?: number;
}

const count = z.int().nonnegative();
const completionSchema = z.object({
  model: z.string().trim().min(1),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({ content: z.string().nullish(), refusal: z.string().nullish() }),
      }),
    )
    .min(1),
  usage: z
    .object({
      total_tokens: count.nullish(),
      prompt_tokens: count.nullish(),
      completion_tokens: count.nullish(),
      prompt_tokens_details: z.object({ cached_tokens: count.nullish() }).nullish(),
      completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
    })
    .optional(),
});

function readCompletion(body: z.infer<typeof completionSchema>): TransportReply {
  const { message, finish_reason } = body.choices[0]!;
  const cached = partOf(body.usage?.prompt_tokens_details?.cached_tokens, body.usage?.prompt_tokens);
  const reasoning = partOf(body.usage?.completion_tokens_details?.reasoning_tokens, body.usage?.completion_tokens);
  return {
    model: body.model,
    ...(finish_reason !== undefined && finish_reason !== 'stop'
      ? { interruption: 'Judge reply interrupted: ' + finish_reason }
      : message.refusal
        ? { refusal: 'The judge model declined to answer: ' + message.refusal }
        : { text: message.content ?? undefined }),
    ...(body.usage?.total_tokens != null && { tokens: body.usage.total_tokens }),
    ...(body.usage?.prompt_tokens != null && { inputTokens: body.usage.prompt_tokens }),
    ...(body.usage?.completion_tokens != null && { outputTokens: body.usage.completion_tokens }),
    ...(cached !== undefined && { cachedTokens: cached }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

/** A client for OpenAI's Chat Completions API, or a compatible server, that asks for JSON in a given shape. */
export function openAIModel(options: Omit<OpenAIEvaluatorOptions, 'provider' | 'maxModelCallCost'>): StructuredModel {
  if (!options.model || (!options.apiKey && !options.baseURL)) throw Error('Configure a model and API key explicitly.');
  const temperature = z.number().min(0).max(2).optional().parse(options.temperature);
  const effort = z.string().trim().min(1).optional().parse(options.effort);
  const url = trimTrailingSlashes(options.baseURL ?? 'https://api.openai.com/v1') + '/chat/completions';
  return async (prompt, call) => {
    const reply = await postJSON({
      url,
      fetch: options.fetch,
      timeout: options.timeout ?? 30000,
      signal: call?.signal,
      headers: options.apiKey ? { Authorization: 'Bearer ' + options.apiKey } : {},
      body: {
        model: options.model,
        ...(temperature !== undefined && { temperature }),
        ...(effort !== undefined && { reasoning_effort: effort }),
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: prompt.schemaName, strict: true, schema: prompt.schema },
        },
      },
    });
    return readCompletion(
      parseGeneration(completionSchema, reply, ['total_tokens', 'prompt_tokens', 'completion_tokens']),
    );
  };
}

export function openAIEvaluator(options: OpenAIEvaluatorOptions): Evaluator {
  return modelEvaluator(
    { provider: options.provider ?? 'openai', model: options.model },
    openAIModel(options),
    options.maxModelCallCost,
    options,
  );
}

type OllamaOptions = Omit<OpenAIEvaluatorOptions, 'provider' | 'apiKey'>;

/** A structured-output client for a local Ollama server, through its OpenAI-compatible API. */
export function ollamaModel(options: OllamaOptions): StructuredModel {
  return openAIModel({
    ...options,
    baseURL: options.baseURL ?? 'http://localhost:11434/v1',
    timeout: options.timeout ?? 120000,
  });
}

/**
 * A judge that runs a local Ollama model through Ollama's OpenAI-compatible API. No key and no
 * network beyond `baseURL` (default `http://localhost:11434/v1`). Set
 * `maxModelCallCost: 0` to run it under a `runBudget` with a cost limit.
 */
export function ollamaEvaluator(options: OllamaOptions): Evaluator {
  return modelEvaluator(
    { provider: 'ollama', model: options.model },
    ollamaModel(options),
    options.maxModelCallCost,
    options,
  );
}
