import { z } from 'zod';
import { errorMessage } from './records.js';

/** An error's message for people. A failed schema check lists its problems instead of raw JSON. */
export function readableError(error: unknown): string {
  return error instanceof z.ZodError ? z.prettifyError(error) : errorMessage(error);
}
