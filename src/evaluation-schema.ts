// The data contracts of model-graded evaluation. Internal: evaluation.ts exports the types.
import { z } from 'zod';
import { usageSchema } from './records.js';

export const text = z.string().trim().min(1);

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
});

export const verdictSchema = z.enum(['pass', 'fail', 'inconclusive']);

export const findingSchema = z.strictObject({
  verdict: verdictSchema,
  criterion: text,
  explanation: text,
  evidence: z.array(z.strictObject({ eventId: text, excerpt: text.optional() })),
  evaluator: z.strictObject({
    provider: text,
    model: text,
    version: text.optional(),
  }),
  /** Set when a judge from `defineJudge` gave the verdict. */
  judge: z
    .strictObject({
      name: text,
      /** Covers the judge's instructions, the criterion and the configured model. */
      hash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  usage: usageSchema.optional(),
});
