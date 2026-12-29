// Builds an Evaluator from a provider transport. The transport only moves the prompt and the reply;
// prompting, budgets and reading the verdict are the same for every provider and live here.
import { fingerprint } from '../records.js';
import type { EvaluationFinding, Evaluator } from '../evaluation.js';
import { partOf, unbudgetedModelCall, type TokenCounts } from '../internal.js';
import { judgePrompt, type VerdictReply } from '../judge-protocol.js';
import { BudgetBlockedError } from '../run-budget.js';
import { NoVerdictError, UnusableReplyError } from '../unusable-reply.js';
import type { z } from 'zod';

// A provider can report spending even when the rest of its response breaks the
// protocol. Keep the original validation error, without attaching the raw reply.
const billedErrors = new WeakSet<Error>();
export function parseGeneration<T>(schema: z.ZodType<T>, body: unknown, counts: readonly string[]): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const usage = body && typeof body === 'object' && 'usage' in body ? body.usage : undefined;
  if (
    usage &&
    typeof usage === 'object' &&
    counts.some((key) => {
      const count = (usage as Record<string, unknown>)[key];
      return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
    })
  )
    billedErrors.add(result.error);
  throw result.error;
}

/** A provider's answer to one judge prompt. */
export interface TransportReply extends TokenCounts {
  interruption?: string;
  /** The model version the provider reports. */
  model: string;
  /** The reply: JSON in the shape of the prompt's `schema`. */
  text?: string;
  /** Set when the model declined to answer. The verdict is then inconclusive. */
  refusal?: string;
  tokens?: number;
}

/** One prompt whose reply must be JSON matching `schema`. */
export interface StructuredPrompt {
  system: string;
  user: string;
  /** JSON Schema for the reply, in the subset providers' structured-output modes accept. */
  schema: Record<string, unknown>;
  /** A short name for the schema. Some providers require one. */
  schemaName: string;
}

/** What a caller sets for one call, apart from the prompt. */
export interface StructuredCallOptions {
  /** Cancels the request. */
  signal?: AbortSignal;
}

/** Sends one prompt to a provider and returns its answer, which is JSON matching the prompt's schema. */
export type StructuredModel = (prompt: StructuredPrompt, options?: StructuredCallOptions) => Promise<TransportReply>;

const usageFields = ['tokens', 'inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens'] as const;
type TokenUsage = Partial<Record<(typeof usageFields)[number], number>>;

/**
 * The usage a reply reports. Other fields of a custom transport's reply are not usage and are left out.
 * A cached or reasoning count above its total is dropped, as the built-in adapters do, so a paid call never fails on it.
 */
function tokenUsage(reply: TransportReply): TokenUsage {
  const usage: TokenUsage = Object.fromEntries(
    usageFields.flatMap((field) => (reply[field] === undefined ? [] : [[field, reply[field]]])),
  );
  const cachedTokens = partOf(reply.cachedTokens, reply.inputTokens);
  const reasoningTokens = partOf(reply.reasoningTokens, reply.outputTokens);
  if (cachedTokens === undefined) delete usage.cachedTokens;
  else usage.cachedTokens = cachedTokens;
  if (reasoningTokens === undefined) delete usage.reasoningTokens;
  else usage.reasoningTokens = reasoningTokens;
  return usage;
}

/** Two calls' usage together. A count that one of them didn't report stays unknown, so it is left out. */
function addUsage(first: TokenUsage, second: TokenUsage): TokenUsage {
  return Object.fromEntries(
    usageFields.flatMap((field) => {
      const [a, b] = [first[field], second[field]];
      return a === undefined || b === undefined ? [] : [[field, a + b]];
    }),
  );
}

/** The verdict in a reply, or why it can't be used. */
function readVerdict(
  reply: TransportReply,
  parse: (text: string | undefined) => VerdictReply,
): VerdictReply | UnusableReplyError {
  if (reply.interruption) throw Error(reply.interruption);
  if (reply.refusal !== undefined) return { verdict: 'inconclusive', explanation: reply.refusal, ids: [] };
  try {
    return parse(reply.text);
  } catch (error) {
    if (error instanceof UnusableReplyError) return error;
    throw error;
  }
}

/**
 * A judge on top of any provider's structured model: it asks for a verdict, with an explanation and
 * citations. A reply that can't be used gets one more try, which names the problem.
 */
export function modelEvaluator(
  configured: { provider: string; model: string },
  model: StructuredModel,
  maxModelCallCost?: number,
  settings?: { effort?: string; temperature?: number; maxTokens?: number },
): Evaluator {
  const { effort, temperature, maxTokens } = settings ?? {};
  const identity =
    effort === undefined && temperature === undefined && maxTokens === undefined
      ? configured
      : {
          ...configured,
          settingsHash: fingerprint({
            effort: effort?.trim() ?? null,
            temperature: temperature ?? null,
            maxTokens: maxTokens ?? null,
          }),
        };
  return {
    budgetAware: true,
    identity: Object.freeze({ ...identity }),
    async evaluate(evidence, requirement, context): Promise<EvaluationFinding> {
      const { system, user, schema, parse, repair } = judgePrompt(evidence, requirement, context?.brief);
      const ask = async (message: string) => {
        const call = async (): Promise<{ value: TransportReply | Error }> => {
          try {
            return {
              value: await model({ system, user: message, schema, schemaName: 'finding' }, { signal: context?.signal }),
            };
          } catch (error) {
            // Let modelCall charge this reply before reporting the schema error.
            if (error instanceof Error && billedErrors.has(error)) return { value: error };
            throw error;
          }
        };
        const result = context ? await context.modelCall(call, maxModelCallCost) : await unbudgetedModelCall(call);
        if (result instanceof Error) throw result;
        return result;
      };
      let reply = await ask(user);
      let usage = tokenUsage(reply);
      let answer = readVerdict(reply, parse);
      let tries = 'The judge gave no usable reply in two tries.';
      if (answer instanceof UnusableReplyError)
        try {
          reply = await ask(repair(answer));
          usage = addUsage(usage, tokenUsage(reply));
          answer = readVerdict(reply, parse);
        } catch (error) {
          if (!(error instanceof BudgetBlockedError)) throw error;
          tries = `The judge gave no usable reply, and the run budget refused a second try (${error.message}).`;
        }
      const shared = {
        criterion: requirement.criterion,
        evaluator: { ...identity, version: reply.model },
        ...(Object.keys(usage).length ? { usage } : {}),
      };
      if (answer instanceof UnusableReplyError)
        throw new NoVerdictError({
          ...shared,
          verdict: 'inconclusive',
          explanation: `${tries} ${answer.message}`,
          evidence: [],
        });
      return {
        ...shared,
        verdict: answer.verdict,
        explanation: answer.explanation,
        evidence: answer.ids.map((eventId) => ({ eventId })),
      };
    },
  };
}
