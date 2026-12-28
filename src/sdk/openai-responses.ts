// The OpenAI Responses API: how Circuit reads a response, and makes one from a scripted reply.
import { randomUUID } from 'node:crypto';
import type { ModelResponse, Usage } from '../core.js';
import { ModelInterruptedError, replyText, toolCallReply, toolCalls } from '../internal.js';
import { openAIUsage } from './openai-usage.js';
import { requireText, type Pricing, type ProviderCall } from './route.js';

type OutputItem =
  | { type: 'message'; content: { type: string; text?: string; refusal?: string }[]; [key: string]: unknown }
  | { type: 'function_call'; name: string; arguments: string; call_id: string; [key: string]: unknown }
  | { type: string; [key: string]: unknown };
/** The parts of an OpenAI response Circuit reads and writes. */
export interface OpenAIResponse {
  id: string;
  object: 'response';
  model: string;
  status?: string;
  output: OutputItem[];
  output_text: string;
  error: { message: string } | null;
  incomplete_details: { reason?: string } | null;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    input_tokens_details?: { cached_tokens?: number | null } | null;
    output_tokens_details?: { reasoning_tokens?: number | null } | null;
  } | null;
  [key: string]: unknown;
}
export interface OpenAIResponsesParams {
  model?: string;
  input?: unknown;
  tools?: { type: string; name?: string }[];
  stream?: boolean | null;
  [key: string]: unknown;
}
const isMessage = (item: OutputItem): item is Extract<OutputItem, { type: 'message' }> => item.type === 'message';
const isFunctionCall = (item: OutputItem): item is Extract<OutputItem, { type: 'function_call' }> =>
  item.type === 'function_call';

function normalize(reply: OpenAIResponse, unrecordedTool: () => void, pricing?: Pricing) {
  const usage = openAIUsage(
    {
      input: reply.usage?.input_tokens,
      output: reply.usage?.output_tokens,
      total: reply.usage?.total_tokens,
      cached: reply.usage?.input_tokens_details?.cached_tokens,
      reasoning: reply.usage?.output_tokens_details?.reasoning_tokens,
    },
    reply.model,
    pricing,
  );
  return {
    usage,
    get result(): ModelResponse {
      // Web search, code interpreter and the like. Circuit's tools don't run them, so the record misses them.
      const others = reply.output.filter((item) => item.type.endsWith('_call') && !isFunctionCall(item));
      if (others.length) unrecordedTool();
      if (reply.status && reply.status !== 'completed')
        throw new ModelInterruptedError(
          'Model interrupted: ' + (reply.incomplete_details?.reason ?? reply.error?.message ?? reply.status),
        );
      const calls = reply.output.filter(isFunctionCall).map((call) => ({
        name: call.name,
        input: JSON.parse(call.arguments || '{}') as Record<string, unknown>,
      }));
      const parts = reply.output.filter(isMessage).flatMap((message) => message.content);
      const text = parts.map((part) => (part.type === 'output_text' ? part.text : '')).join('');
      if (!calls.length && !text.trim() && others.length)
        throw Error(
          'wrapOpenAI can record only text and function calls, and the model replied with ' + others[0]!.type + '.',
        );
      return calls.length
        ? toolCallReply(calls, text)
        : { type: 'text', text: requireText(text, parts.find((part) => part.refusal)?.refusal) };
    },
  };
}

function synthesize(response: ModelResponse, model: string, usage: Readonly<Usage>): OpenAIResponse {
  const text = replyText(response);
  const id = () => randomUUID().replace(/-/g, '');
  return {
    id: 'resp_circuit_' + id(),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: 'completed',
    output: [
      ...(text === undefined
        ? []
        : [
            {
              type: 'message',
              id: 'msg_' + id(),
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text, annotations: [] }],
            },
          ]),
      ...toolCalls(response).map((call) => ({
        type: 'function_call',
        id: 'fc_' + id(),
        call_id: 'call_' + id(),
        name: call.name,
        arguments: JSON.stringify(call.input),
        status: 'completed',
      })),
    ],
    output_text: text ?? '',
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: null,
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: 'auto',
    tools: [],
    top_p: null,
    usage: {
      input_tokens: usage.inputTokens ?? 0,
      output_tokens: usage.outputTokens ?? 0,
      total_tokens: usage.tokens ?? 0,
      input_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
      output_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
    },
  };
}

/** One `responses.create` call, except for how it is sent. `unrecordedTool` hears about OpenAI's own tools. */
export function responsesCall(
  params: OpenAIResponsesParams,
  unrecordedTool: () => void,
  pricing?: Pricing,
): Omit<ProviderCall<OpenAIResponse>, 'send'> {
  const { model, input, tools } = params;
  // What else can shape the prompt: a stored one, or earlier turns that OpenAI keeps.
  const stored = ['instructions', 'prompt', 'conversation', 'previous_response_id'].filter(
    (key) => params[key] != null,
  );
  return {
    input: {
      ...(model !== undefined && { model }),
      ...Object.fromEntries(stored.map((key) => [key, params[key]])),
      ...(input !== undefined && { input }),
      tools: (tools ?? []).map((tool) => tool.name ?? tool.type),
    },
    normalize: (reply) => normalize(reply, unrecordedTool, pricing),
    synthesize: (response, usage) => synthesize(response, model ?? 'scripted', usage),
  };
}
