import { APICallError } from 'ai';

/** A provider error as the AI SDK's providers throw it. The header keeps the SDK's retry delay short. */
export const providerError = (details: { statusCode?: number; cause?: unknown }) =>
  new APICallError({
    message: 'Provider failed',
    url: 'http://model.test',
    requestBodyValues: {},
    responseHeaders: { 'retry-after-ms': '1' },
    isRetryable: true,
    ...details,
  });
