// Anthropic Messages: client.messages.create, through Circuit.
import { randomUUID } from 'node:crypto';
import type { ExecutionContext, ModelResponse, Usage } from '../core.js';
import { ModelInterruptedError, replyText, toolCallReply, toolCalls } from '../internal.js';
import { callOriginal, estimate, requireText, routeModelCall, withSignal, wrapClient, type Pricing } from './route.js';

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: string; [key: string]: unknown };
/** The parts of an Anthropic message Circuit reads and writes. */
export interface AnthropicMessage {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: Block[];
  stop_reason: string | null;
  stop_sequence: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  };
}
interface AnthropicParams {
  model: string;
  messages: unknown[];
  system?: unknown;
  tools?: { name: string }[];
  stream?: boolean;
  [key: string]: unknown;
}
/** Any client with `messages.create`, such as `new Anthropic()` from `@anthropic-ai/sdk`. */
export interface AnthropicLike {
  messages: { create(params: any, options?: any): any };
}
export interface WrapAnthropicOptions {
  pricing?: Pricing;
}

const path = 'messages.create';

function normalize(reply: AnthropicMessage, ctx: ExecutionContext, pricing?: Pricing) {
  // input_tokens leaves out prompt-cache reads and writes, which Anthropic reports separately.
  // They are priced at the input rate here; set pricing to an average rate if that differs.
  const { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } = reply.usage;
  const input = input_tokens + (cache_creation_input_tokens ?? 0) + (cache_read_input_tokens ?? 0);
  const usage = estimate(input, output_tokens, pricing);
  if (cache_read_input_tokens != null) usage.cachedTokens = cache_read_input_tokens;
  if (reply.model) usage.model = reply.model;
  return {
    usage,
    get result(): ModelResponse {
      // Usage is on the bill now. A server tool may have run even on an interrupted turn.
      const content = Array.isArray(reply.content) ? reply.content : undefined;
      if (
        content?.some(
          (b) =>
            typeof b?.type === 'string' &&
            (b.type === 'server_tool_use' || b.type === 'mcp_tool_use' || b.type.endsWith('_tool_result')),
        )
      )
        ctx.unrecorded?.('tools');
      if (!['end_turn', 'tool_use', 'stop_sequence', 'refusal'].includes(reply.stop_reason ?? ''))
        throw new ModelInterruptedError('Model interrupted: ' + reply.stop_reason);
      if (!content) throw Error('Expected Anthropic response content to be an array.');
      const calls = content
        .filter((b): b is Extract<Block, { type: 'tool_use' }> => b.type === 'tool_use')
        .map((b) => ({ name: b.name, input: b.input }));
      const text = content
        .filter((b): b is Extract<Block, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('');
      return calls.length
        ? toolCallReply(calls, text)
        : {
            type: 'text',
            text: requireText(text, reply.stop_reason === 'refusal' ? 'stop_reason refusal' : undefined),
          };
    },
  };
}
function synthesize(response: ModelResponse, model: string, usage: Readonly<Usage>): AnthropicMessage {
  const calls = toolCalls(response);
  const text = replyText(response);
  return {
    id: 'msg_circuit_' + randomUUID(),
    type: 'message',
    role: 'assistant',
    model,
    content: [
      ...(text === undefined ? [] : [{ type: 'text', text }]),
      ...calls.map((c) => ({
        type: 'tool_use',
        id: 'toolu_' + randomUUID().replace(/-/g, ''),
        name: c.name,
        input: c.input,
      })),
    ],
    stop_reason: calls.length ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (usage.inputTokens ?? 0) - (usage.cachedTokens ?? 0)),
      output_tokens: usage.outputTokens ?? 0,
      ...(usage.cachedTokens !== undefined && { cache_read_input_tokens: usage.cachedTokens }),
    },
  };
}

/**
 * The same client, with `messages.create` going through Circuit: scripted replies in mock mode,
 * the real API in live mode. Replies keep Anthropic's shape. Streaming is unsupported.
 * In mock mode, any other method that would send a request fails the execution instead. In live mode
 * it is sent, and model coverage drops to `partial`.
 */
export function wrapAnthropic<T extends AnthropicLike>(
  client: T,
  ctx: ExecutionContext,
  options: WrapAnthropicOptions = {},
): T {
  const create = (real: T) => async (params: AnthropicParams, requestOptions?: { signal?: AbortSignal }) => {
    if (params.stream) throw Error('Streaming is unsupported by wrapAnthropic.');
    return routeModelCall<AnthropicMessage>(ctx, {
      input: {
        model: params.model,
        ...(params.system === undefined ? {} : { system: params.system }),
        messages: params.messages,
        tools: (params.tools ?? []).map((t) => t.name),
      },
      send: (signal) =>
        callOriginal(real, path, params, withSignal(requestOptions, signal)) as Promise<AnthropicMessage>,
      normalize: (reply) => normalize(reply, ctx, options.pricing),
      synthesize: (response, usage) => synthesize(response, params.model, usage),
    });
  };
  // The SDK stream helper calls .withResponse() on create(). Reject before it
  // starts a second, detached promise against our non-streaming implementation.
  return wrapClient(client, ctx, 'wrapAnthropic', (real) => ({ [path]: create(real) }), {
    'messages.stream': () => {
      throw Error('Streaming is unsupported by wrapAnthropic.');
    },
  });
}
