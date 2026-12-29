// The OpenAI SDK through Circuit: chat completions and the Responses API, with their parse helpers.
import type { ExecutionContext } from '../core.js';
import { chatCall, type OpenAIChatCompletion, type OpenAIChatParams } from './openai-chat.js';
import { responsesCall, type OpenAIResponse, type OpenAIResponsesParams } from './openai-responses.js';
import {
  callOriginal,
  isConfigurable,
  routeModelCall,
  throughHelper,
  withSignal,
  wrapClient,
  type Pricing,
  type ProviderCall,
} from './route.js';

/** Any client with `chat.completions.create`, such as `new OpenAI()` from the `openai` package. */
export interface OpenAILike {
  chat: { completions: { create(params: any, options?: any): any } };
}
export interface WrapOpenAIOptions {
  pricing?: Pricing;
}
interface RequestOptions {
  signal?: AbortSignal;
  /** Read by `responses.parse` itself, and never sent. */
  parseAs?: unknown;
}

/**
 * The same client, with `chat.completions` and `responses` calls going through Circuit: scripted
 * replies in mock mode, the real API in live mode. That covers `create` and `parse` of both. Replies
 * keep OpenAI's shape. Streaming is unsupported. In mock mode, any other method that would send a
 * request fails the execution instead. In live mode it is sent, and model coverage drops to `partial`.
 */
export function wrapOpenAI<T extends OpenAILike>(client: T, ctx: ExecutionContext, options: WrapOpenAIOptions = {}): T {
  return wrapClient(client, ctx, 'wrapOpenAI', (real) => {
    async function send<Reply>(
      path: string,
      params: { stream?: boolean | null },
      call: Omit<ProviderCall<Reply>, 'send'>,
      requestOptions?: RequestOptions,
    ) {
      if (params.stream) throw Error('Streaming is unsupported by wrapOpenAI.');
      const { parseAs: _parseAs, ...sent } = requestOptions ?? {};
      return routeModelCall<Reply>(ctx, {
        ...call,
        send: (signal) => callOriginal(real, path, params, withSignal(sent, signal)) as Promise<Reply>,
      });
    }
    const chat = (params: OpenAIChatParams, requestOptions?: RequestOptions) =>
      send<OpenAIChatCompletion>('chat.completions.create', params, chatCall(params, options.pricing), requestOptions);
    const responses = (params: OpenAIResponsesParams, requestOptions?: RequestOptions) =>
      send<OpenAIResponse>(
        'responses.create',
        params,
        responsesCall(params, () => ctx.unrecorded?.('tools'), options.pricing),
        requestOptions,
      );
    const create = { 'chat.completions.create': chat, 'responses.create': responses };
    // The SDK's own `parse` runs around the call, which takes a copy of the client. A hand-written fake keeps its own.
    if (!isConfigurable(real)) return create;
    return {
      ...create,
      'chat.completions.parse': async (params: OpenAIChatParams, requestOptions?: RequestOptions) =>
        throughHelper(real, ctx, 'chat.completions.parse', () => chat(params, requestOptions), params, {
          ...requestOptions,
          maxRetries: 0,
        }),
      'responses.parse': async (params: OpenAIResponsesParams, requestOptions?: RequestOptions) =>
        throughHelper(real, ctx, 'responses.parse', () => responses(params, requestOptions), params, {
          ...requestOptions,
          maxRetries: 0,
        }),
    };
  });
}
