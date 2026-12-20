// Builds an Evaluator from a provider transport. The transport only moves the prompt and the reply;
// prompting, budgets and reading the verdict are the same for every provider and live here.
import type { EvaluationFinding, Evaluator } from '../evaluation.js';
import { unbudgetedModelCall } from '../internal.js';
import { judgePrompt, parseVerdictReply, verdictReplyJSONSchema } from '../judge-protocol.js';

/** A provider's answer to one judge prompt. */
export interface TransportReply {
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

/** Sends one prompt to a provider and returns its answer, which is JSON matching the prompt's schema. */
export type StructuredModel = (prompt: StructuredPrompt) => Promise<TransportReply>;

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
        value: await model({ ...prompt, schema: verdictReplyJSONSchema, schemaName: 'finding' }),
      });
      const reply = context
        ? await context.modelCall(call, maxModelCallCost)
        : await unbudgetedModelCall(call);
      const shared = {
        criterion: requirement.criterion,
        evaluator: { ...identity, version: reply.model },
        ...(reply.tokens === undefined ? {} : { usage: { tokens: reply.tokens } }),
      };
      if (reply.refusal !== undefined)
        return { ...shared, verdict: 'inconclusive', explanation: reply.refusal, evidence: [] };
      if (!reply.text) throw Error('The judge returned no reply text.');
      const answer = parseVerdictReply(reply.text);
      return {
        ...shared,
        verdict: answer.verdict,
        explanation: answer.explanation,
        evidence: answer.ids.map((eventId) => ({ eventId })),
      };
    },
  };
}
