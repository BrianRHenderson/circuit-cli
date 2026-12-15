import { z } from 'zod';
const positive = z.int().positive();
/** Per-run and per-test budget limits: counts are integers, cost is a decimal. */
export const budgetSchema = z.strictObject({
  modelCalls: z.int().nonnegative().optional(),
  steps: z.int().nonnegative().optional(),
  cost: z.number().nonnegative().optional(),
});
const budget = budgetSchema;
const runLimit = budget.omit({ steps: true });
const runBudget = runLimit.extend({
  enforcement: z.enum(['hard', 'soft']).optional(),
  agent: runLimit.optional(),
  evaluator: runLimit.optional(),
});
const baselineChecks = z
  .strictObject({
    minSamples: positive,
    maxPassRateDrop: z.number().nonnegative().optional(),
    maxMedianIncreaseMs: z.number().nonnegative().optional(),
    maxP95IncreaseMs: z.number().nonnegative().optional(),
    maxCostIncrease: z.number().nonnegative().optional(),
    maxModelCallsIncrease: z.number().nonnegative().optional(),
    maxCriticalIncrease: z.number().nonnegative().optional(),
  })
  .refine(
    (checks) => Object.entries(checks).some(([key, value]) => key !== 'minSamples' && value !== undefined),
    'Configure at least one baseline rule.',
  );
export type BaselineChecks = z.infer<typeof baselineChecks>;
const schema = z.strictObject({
  baselineChecks: baselineChecks.optional(),
  include: z.array(z.string()),
  exclude: z.array(z.string()),
  mode: z.enum(['mock', 'live']),
  allowLive: z.boolean(),
  timeout: positive.max(2147483647),
  concurrency: positive,
  trials: positive,
  minPassRate: z.number().min(0).max(1),
  retries: z.int().nonnegative(),
  isolation: z.enum(['worker', 'process']),
  artifacts: z.enum(['on-failure', 'always', 'never']),
  directory: z.string().min(1),
  reporters: z.array(z.enum(['terminal', 'json', 'junit'])),
  budget,
  testBudget: budget,
  runBudget,
  evaluation: z.boolean(),
  redaction: z.strictObject({
    keys: z.array(z.string()).optional(),
    secrets: z.array(z.string()).optional(),
  }),
});
export type Config = z.infer<typeof schema>;
export type CircuitConfig = Partial<Config>;
export function defineConfig(config: CircuitConfig) {
  return schema.partial().parse(config);
}
const defaults: Config = {
  include: [],
  exclude: [],
  mode: 'mock',
  allowLive: true,
  timeout: 5000,
  concurrency: 1,
  trials: 1,
  minPassRate: 1,
  retries: 0,
  isolation: 'worker',
  artifacts: 'on-failure',
  directory: '.circuit',
  reporters: ['terminal'],
  budget: {},
  testBudget: {},
  runBudget: {},
  evaluation: true,
  redaction: {},
};
export function resolveConfig(...layers: CircuitConfig[]): Config {
  let config = defaults;
  for (const input of layers) {
    const layer = defineConfig(input);
    const merged = { ...config, ...layer };
    for (const key of ['budget', 'testBudget'] as const) {
      merged[key] = { ...config[key] };
      for (const metric of ['cost', 'steps', 'modelCalls'] as const) {
        const limit = layer[key]?.[metric];
        if (limit !== undefined) merged[key][metric] = Math.min(config[key][metric] ?? Infinity, limit);
      }
    }
    merged.allowLive = config.allowLive && layer.allowLive !== false;
    merged.evaluation = config.evaluation && layer.evaluation !== false;
    merged.redaction = {
      keys: [...(config.redaction.keys ?? []), ...(layer.redaction?.keys ?? [])],
      secrets: [...(config.redaction.secrets ?? []), ...(layer.redaction?.secrets ?? [])],
    };
    config = merged;
  }
  if (!config.allowLive && config.mode === 'live')
    throw Error('Live dependencies are disabled by configuration.');
  return schema.parse(config);
}
