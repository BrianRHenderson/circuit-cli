// The data contracts of model-graded evaluation. Internal: evaluation.ts exports the types.
import { z } from 'zod';
import { usageSchema } from './records.js';

export const text = z.string().trim().min(1);

export const verdictSchema = z.enum(['pass', 'fail', 'inconclusive']);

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

const evaluatorSchema = z.strictObject({
  settingsHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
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
    /** The first judge's verdict, which the appeal replaced. */
    original: z.strictObject(verdictFields),
  }),
  z.strictObject({
    status: z.literal('skipped'),
    reason: z.literal('budget'),
  }),
]);

/** Shows whether two judges got the same task, without its text. Circuit sets it; evaluators can't. */
export const taskFingerprintSchema = z.strictObject({
  /** Of the redacted task that the evaluator got. Null when the test has no task. */
  hash: z.string().nullable(),
  /** Set when redaction changed the task, so that an equal hash may stand for another one. */
  redacted: z.literal(true).optional(),
});

export const findingSchema = evaluatorFindingSchema.extend({
  appeal: appealSchema.optional(),
  /** Set by `toMeetCriterion` and `test.judge`. Absent from other matchers and in reports from before 0.44.0. */
  taskFingerprint: taskFingerprintSchema.optional(),
});
