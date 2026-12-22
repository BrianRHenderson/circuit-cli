// Builds an Evaluator from a provider transport. The transport only moves the prompt and the reply;
// prompting, budgets and reading the verdict are the same for every provider and live here.
import type { EvaluationFinding, Evaluator } from '../evaluation.js';
import { partOf, unbudgetedModelCall, type TokenCounts } from '../internal.js';
import { judgePrompt, parseVerdictReply, verdictReplyJSONSchema } from '../judge-protocol.js';

/** A provider's answer to one judge prompt. */
export interface TransportReply extends TokenCounts {
  /** The model version the provider reports. */
  model: string;
  /** The reply: JSON in the shape of `verdictReplyJSONSchema`. */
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

/**
 * The usage a reply reports. Other fields of a custom transport's reply are not usage and are left out.
 * A cached or reasoning count above its total is dropped, as the built-in adapters do, so a paid call never fails on it.
 */
function tokenUsage(reply: TransportReply) {
  const usage = Object.fromEntries(usageFields.flatMap((field) => (reply[field] === undefined ? [] : [[field, reply[field]]])));
  const cachedTokens = partOf(reply.cachedTokens, reply.inputTokens);
  const reasoningTokens = partOf(reply.reasoningTokens, reply.outputTokens);
  if (cachedTokens === undefined) delete usage.cachedTokens;
  else usage.cachedTokens = cachedTokens;
  if (reasoningTokens === undefined) delete usage.reasoningTokens;
  else usage.reasoningTokens = reasoningTokens;
  return usage;
}

/** A judge on top of any provider's structured model: it asks for a verdict in `verdictReplyJSONSchema`. */
export function modelEvaluator(
  identity: { provider: string; model: string },
  model: StructuredModel,
  maxModelCallCost?: number,
): Evaluator {
  return {
    budgetAware: true,
    identity: Object.freeze({ ...identity }),
    async evaluate(evidence, requirement, context): Promise<EvaluationFinding> {
      const prompt = judgePrompt(evidence, requirement, context?.brief);
      const call = async () => ({
        value: await model(
          { ...prompt, schema: verdictReplyJSONSchema, schemaName: 'finding' },
          { signal: context?.signal },
        ),
      });
      const reply = context
        ? await context.modelCall(call, maxModelCallCost)
        : await unbudgetedModelCall(call);
      const { model: version, text, refusal } = reply;
      const usage = tokenUsage(reply);
      const shared = {
        criterion: requirement.criterion,
        evaluator: { ...identity, version },
        ...(Object.keys(usage).length ? { usage } : {}),
      };
      if (refusal !== undefined)
        return { ...shared, verdict: 'inconclusive', explanation: refusal, evidence: [] };
      if (!text) throw Error('The judge returned no reply text.');
      const answer = parseVerdictReply(text);
      return {
        ...shared,
        verdict: answer.verdict,
        explanation: answer.explanation,
        evidence: answer.ids.map((eventId) => ({ eventId })),
      };
    },
  };
}
