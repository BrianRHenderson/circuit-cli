// Live model calls that got no reply, as reports keep and show them. The saved report reader uses this too,
// so nothing here may load Vitest. execution/live-calls.ts observes the calls.
import { z } from 'zod';

const count = z.int().nonnegative();

/**
 * The live model call whose error, or whose wait, ended an attempt. `kind` is what the error's HTTP status, type
 * or code shows, and `unknown` without one. Nothing else of the error is kept, because the rest is the provider's text.
 */
export const callFailure = z.object({
  /** What was under way. A failure that no live model call is behind isn't here. */
  stage: z.literal('model-call'),
  kind: z.enum(['rejected', 'connection', 'timeout', 'unknown']),
  /** The HTTP status of a rejected call. */
  status: z.int().optional().catch(undefined),
  /** A network code of Node, such as `ECONNREFUSED`. */
  code: z.string().optional().catch(undefined),
  /** Replies that the execution had from other live calls by then. */
  replies: count,
});
export type CallFailure = z.infer<typeof callFailure>;

/** One entry for each execution with a live model call that got no reply. */
export const unansweredCalls = z.array(
  z.object({
    /** The `id` of the execution's record. */
    executionId: z.string(),
    /** Live model calls that were sent. One that a budget refused, or that a script answered, isn't. */
    calls: count,
    /** How many of them gave Circuit a reply. */
    replies: count,
  }),
);
export type UnansweredCalls = z.infer<typeof unansweredCalls>;

/**
 * The same two as a report has them, where the project's own redaction can have masked a name. They explain a
 * result and decide none, so what can't be read is left out.
 */
export const savedCallFailure = callFailure.optional().catch(undefined);
export const savedUnansweredCalls = unansweredCalls.optional().catch(undefined);

const kinds = { rejected: 'rejected', connection: 'connection failed', timeout: 'timed out', unknown: 'failed' };
/** For people. Undefined when there is no failure, or none that can be read. */
export function callFailureText(failure: unknown) {
  const read = savedCallFailure.parse(failure);
  if (!read) return undefined;
  const { kind, status, code, replies } = read;
  const detail = status !== undefined ? ` with HTTP ${status}` : code !== undefined ? ` (${code})` : '';
  // A server that loads a model, is busy or is stuck looks the same from here.
  const cause = detail || kind === 'rejected' ? '' : ', cause unknown';
  return `No reply to a model call: ${kinds[kind]}${detail}${cause}. Replies in this execution: ${replies}.`;
}
