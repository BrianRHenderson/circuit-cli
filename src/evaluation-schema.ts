// The data contracts of model-graded evaluation. Internal: evaluation.ts exports the types.
import { z } from 'zod';
import { usageSchema } from './records.js';

export const text = z.string().trim().min(1);

export const verdictSchema = z.enum(['pass', 'fail', 'inconclusive']);

const rate = z.number().min(0).max(1);
/** The share of each verdict kind that goes to the appeals judge, from 0 to 1. */
export const sampleRatesSchema = z.strictObject({
  pass: rate.optional(),
  fail: rate.optional(),
  inconclusive: rate.optional(),
});

export const criterionSchema = z.strictObject({
  criterion: text,
  reference: text.optional(),
  required: z.array(text).optional(),
  prohibited: z.array(text).optional(),
  actions: z.array(text).optional(),
  critical: z.boolean().optional(),
  /** What a passing answer looks like, in the test author's words. */
  passWhen: text.optional(),
  /** What a failing answer looks like. */
  failWhen: text.optional(),
  /** Appeal rates for this criterion only. Removed before the criterion reaches a judge. */
  appealSample: sampleRatesSchema.optional(),
});

const evaluatorSchema = z.strictObject({
  provider: text,
  model: text,
  version: text.optional(),
});
const judgeSchema = z.strictObject({
  name: text,
  /** Covers the judge's instructions, the criterion and the configured model. */
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});
const verdictFields = {
  verdict: verdictSchema,
  explanation: text,
  evidence: z.array(z.strictObject({ eventId: text, excerpt: text.optional() })),
  evaluator: evaluatorSchema,
  usage: usageSchema.optional(),
};

/** What an evaluator returns. */
export const evaluatorFindingSchema = z.strictObject({
  ...verdictFields,
  criterion: text,
  /** Set when a judge from `defineJudge` gave the verdict. */
  judge: judgeSchema.optional(),
});

/** How an appeal went. Circuit sets it; evaluators can't. */
export const appealSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['upheld', 'overturned']),
    /** The sample rate this verdict was picked at. */
    rate,
    /** The first judge's verdict, which the appeal replaced. */
    original: z.strictObject(verdictFields),
  }),
  z.strictObject({
    status: z.literal('skipped'),
    reason: z.enum(['max-appeals', 'budget']),
    rate,
  }),
]);

export const findingSchema = evaluatorFindingSchema.extend({ appeal: appealSchema.optional() });
