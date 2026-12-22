import { z } from 'zod';
import { budgetSchema, ConfigurationError, MAX_TIMER_MS } from './internal.js';
import { providerSchema } from './providers/names.js';
const positive = z.int().positive();
/**
 * The files the starter config runs. The extensions are listed so snapshots such as
 * `x.circuit.test.ts.snap` don't match.
 */
export const circuitInclude = '**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}';
/** The glob that keeps Circuit's files out of plain Vitest runs, as `circuit init` writes it. */
export const circuitExclude = '**/*.circuit.test.*';
const budget = budgetSchema;
const runLimit = budget.omit({ steps: true });
const runBudget = runLimit.extend({
  enforcement: z.enum(['hard', 'soft']).optional(),
  agent: runLimit.optional(),
  evaluator: runLimit.optional(),
  maxAppeals: z.int().nonnegative().optional(),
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
/** The model `circuit generate` writes cases with. Plain data: the API key comes from the environment. */
const generator = z.strictObject({
  provider: providerSchema,
  model: z.string().trim().min(1),
  baseURL: z.url().optional(),
  /** Milliseconds per generator call. Default 120000, since one reply holds every variant. */
  timeout: z.int().positive().optional(),
  /**
   * The name of the environment variable that holds the key, such as `GATEWAY_KEY`. Needed for a
   * `baseURL` server that wants a key, since the provider's own key never goes to a custom server.
   */
  apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
});
export type GeneratorConfig = z.infer<typeof generator>;
const schema = z.strictObject({
  baselineChecks: baselineChecks.optional(),
  include: z.array(z.string()),
  exclude: z.array(z.string()),
  mode: z.enum(['mock', 'live']),
  allowLive: z.boolean(),
  /** Milliseconds for one execution. */
  timeout: positive.max(MAX_TIMER_MS),
  /** Milliseconds for one trial: setup, every execution and every judge call. See trial-limits.ts. */
  trialTimeout: positive.max(MAX_TIMER_MS).optional(),
  concurrency: positive,
  /** Test files run at once, across Vitest workers. Unset leaves Vitest's default. */
  fileConcurrency: positive.optional(),
  trials: positive,
  minPassRate: z.number().min(0).max(1),
  retries: z.int().nonnegative(),
  /** Fail a trial that passes with scripted replies left over. Otherwise they are only reported. */
  strictScripts: z.boolean().optional(),
  isolation: z.enum(['worker', 'process']),
  artifacts: z.enum(['on-failure', 'always', 'never']),
  directory: z.string().min(1),
  reporters: z.array(z.enum(['terminal', 'json', 'junit'])),
  budget,
  testBudget: budget,
  runBudget,
  evaluation: z.boolean(),
  /** Where the CLI looks for judges. Default `judges/**\/*.judge.ts`. */
  judges: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  /** The model `circuit generate` uses. There is no default. */
  generator: generator.optional(),
  /** How state is compared in `circuit diff` and baselines. */
  state: z.strictObject({
    /** State paths to leave out, such as `order.updatedAt` or `order.items.*.id`. */
    ignore: z.array(z.string().regex(/^[^.]+(\.[^.]+)*$/, 'a dot path such as order.updatedAt')).optional(),
  }),
  redaction: z.strictObject({
    keys: z.array(z.string()).optional(),
    secrets: z.array(z.string()).optional(),
  }),
});
export type Config = z.infer<typeof schema>;
/** What a config file or test may set. Provider aliases such as `claude` are accepted here. */
export type CircuitConfig = Partial<z.input<typeof schema>>;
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
  state: {},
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
    throw new ConfigurationError('Live dependencies are disabled by configuration.');
  return schema.parse(config);
}
