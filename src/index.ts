import { redactRecord } from './redaction.js';
import type { WorkerSettings } from './worker-settings.js';
import { startBudgetSession } from './run-budget-ipc.js';
import type { DatasetCase, DatasetSelection, DatasetSelectionManifest } from './datasets.js';
import { afterAll, describe, test as base, type TestContext, type TestAPI } from 'vitest';
import { readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { stableId } from './identity.js';
import { registrationMeta, taskPath } from './runner/vitest-task.js';
import {
  BudgetLedger,
  createEnvironment,
  ExecutionError,
  fingerprint,
  runAgent,
  type Budget,
  type Execution,
  type MaybePromise,
  type Metadata,
} from './core.js';
import { conversations, type Run } from './conversation.js';
import { redact, safeEvidence, storeExecution, type Evaluator } from './evidence.js';
import { assertionScope, InconclusiveError } from './matchers.js';
import { resolveConfig, type CircuitConfig, type Config } from './config.js';
import { markLive } from './unused-scripts.js';
import { classify, ConfigurationError, runTrials, type Attempt, type TrialEnvironment, type TrialReport } from './trials.js';
import { liveCapabilityMessage } from './internal.js';
import { testLimit, trialLimit } from './trial-limits.js';
import { budgetSources } from './budget-ledger.js';
import { hasRunBudgetLimits, needsBudgetCoordinator } from './run-budget.js';
import { registerJudgeTests, type JudgeTestOptions } from './judge-tests.js';
import type { AnyJudge } from './judge-shape.js';
export * from './matchers.js';
export * from './core.js';
export * from './evidence.js';
export * from './trials.js';
export * from './config.js';
export * from './conversation.js';
export * from './datasets.js';
export * from './isolation.js';
export { type JudgeTestOptions } from './judge-tests.js';
export { appealEffects, judgeAgreement } from './judge-case-run.js';
export { type AppealMode } from './judge-modes.js';
export {
  appendJudgeCases,
  defaultCaseFile,
  parseJudgeCase,
  parseJudgeCases,
  readJudgeCases,
  type JudgeCase,
} from './judge-cases.js';

export interface CircuitFixtures extends TrialEnvironment {
  run: Run;
  conversation: ReturnType<typeof conversations>;
  soft(check: () => MaybePromise<void>): Promise<void>;
}
export type CircuitTestOptions = CircuitConfig & {
  caseId?: string;
  fixture?: unknown;
  metadata?: Partial<Metadata>;
  /** The judge `toMeetCriterion` uses when it isn't given one: a `defineJudge` judge or any evaluator. */
  evaluator?: Evaluator;
  /** What this test asks the agent to do. Judges get it with each `toMeetCriterion` criterion. */
  task?: string;
  setup?: (env: TrialEnvironment) => MaybePromise<void>;
};
type Callback = (ctx: CircuitFixtures & TestContext) => MaybePromise<void>;
/** A setting the test or its suite chose that a CLI flag replaced for this run. */
export interface CliOverride {
  setting: string;
  test: unknown;
  cli: unknown;
}
export interface TestReport extends TrialReport {
  testId: string;
  configurationErrors?: { message: string; blockedTrials: number }[];
  cliOverrides?: CliOverride[];
  fixtureHash: string | null;
  configHash: string;
  datasetSelection?: DatasetSelectionManifest;
}
export interface CircuitTest {
  (name: string, callback: Callback, timeout?: number): void;
  (name: string, options: CircuitTestOptions, callback: Callback): void;
  each<T>(
    rows: DatasetSelection<T>,
  ): (
    name: string,
    callback: (row: DatasetCase<T>, ctx: CircuitFixtures & TestContext) => MaybePromise<void>,
  ) => void;
  each<T>(
    rows: readonly T[],
  ): (name: string, callback: (row: T, ctx: CircuitFixtures & TestContext) => MaybePromise<void>) => void;
  /**
   * Turns each reviewed case in the judge's case file (default `judges/<name>/cases.jsonl`) into a
   * test that passes when the judge gives the expected verdict. Unreviewed cases are skipped.
   */
  judge(judge: AnyJudge, options?: JudgeTestOptions): void;
}
// Rerun publishes its selection after collection, so read the current payload each time.
function settings(): WorkerSettings {
  return JSON.parse(process.env.CIRCUIT_SETTINGS ?? '{}');
}

type PinnedSettings = Pick<Config, 'trials' | 'minPassRate'>;

function collectCliOverrides(
  suite: CircuitConfig,
  local: CircuitConfig,
  cli: CircuitConfig | undefined,
  pinned: PinnedSettings | undefined,
): CliOverride[] {
  const cliOverrides: CliOverride[] = [];
  for (const setting of ['trials', 'minPassRate', 'concurrency', 'retries', 'timeout', 'mode'] as const) {
    if (pinned && setting in pinned) continue;
    const chosen = local[setting] ?? suite[setting];
    if (chosen !== undefined && cli?.[setting] !== undefined && cli[setting] !== chosen)
      cliOverrides.push({ setting, test: chosen, cli: cli[setting] });
  }
  return cliOverrides;
}

/** True when `file`'s real folder is `directory` or below it. A missing folder holds nothing. */
async function isInside(directory: string, file: string) {
  try {
    const path = relative(await realpath(directory), await realpath(dirname(file)));
    return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
  } catch {
    return false;
  }
}

/** One test owns the deferred records across its trials and retries. */
function testArtifacts(config: Config) {
  const unsaved = new WeakSet<Execution>();

  async function capture(env: TrialEnvironment, record: Execution) {
    env.records.push(record);
    // In on-failure mode, records are written in finalize once the verdict is known.
    if (config.artifacts === 'on-failure') unsaved.add(record);
    else if (config.artifacts === 'always')
      env.artifacts.push(await storeExecution(record, config.directory, config.redaction));
  }

  async function finalize(result: Attempt) {
    if (config.artifacts === 'on-failure' && result.verdict === 'pass') {
      // Circuit's own records are never written for a passing attempt, so these are files the test
      // added. Only those in the evidence folder are Circuit's to clean up.
      const owned = await Promise.all(result.artifacts.map((file) => isInside(config.directory, file)));
      await Promise.all(result.artifacts.filter((_, i) => owned[i]).map((file) => rm(file, { force: true })));
      result.artifacts = result.artifacts.filter((_, i) => !owned[i]);
    } else if (config.artifacts === 'on-failure') {
      const pending = result.records.filter((record) => unsaved.has(record));
      result.artifacts.push(
        ...(await Promise.all(
          pending.map((record) => storeExecution(record, config.directory, config.redaction)),
        )),
      );
    }
    result.records = result.records.map((record) => safeEvidence(record, config.redaction));
  }

  return { capture, finalize };
}

function configured(suite: CircuitConfig, register: typeof base.skip): CircuitTest {
  /** `pinned` settings win over every layer, the CLI's included. Judge tests pin one trial. */
  function prepare(
    options: CircuitTestOptions,
    datasetSelection?: DatasetSelectionManifest,
    pinned?: PinnedSettings,
  ) {
    const { caseId, fixture, metadata, evaluator, task, setup, ...local } = options;
    const { project, cli, metadata: projectMeta, runBudgetEndpoint } = settings();
    if (suite.runBudget || local.runBudget) throw Error('runBudget must be configured at project scope.');
    if (suite.state || local.state) throw Error('state must be configured at project scope.');
    if (suite.fileConcurrency !== undefined || local.fileConcurrency !== undefined)
      throw Error('fileConcurrency must be configured at project scope or with --file-concurrency.');
    const config = { ...resolveConfig(project ?? {}, suite, local, cli ?? {}), ...pinned };
    const { fileConcurrency: _scheduling, state: _comparison, ...hashedConfig } = config;
    const cliOverrides = collectCliOverrides(suite, local, cli, pinned);
    if (!runBudgetEndpoint && needsBudgetCoordinator(config.runBudget))
      throw Error('runBudget requires the Circuit CLI coordinator.');
    const fixtureHash = fixture === undefined ? (metadata?.fixtureHash ?? null) : fingerprint(fixture);
    const timeout = testLimit(config);
    /** Names the layer behind each limit of `key`, so a budget stop says which setting to change. */
    const setIn = (key: 'budget' | 'testBudget', runBudget?: Budget) =>
      budgetSources([
        ['the project config', project?.[key]],
        ['suiteTest', suite[key]],
        ["the test's options", local[key]],
        ["run's options", runBudget],
      ]);
    async function execute(ctx: TestContext, fn: Callback) {
      const testId = stableId(taskPath(ctx.task), caseId),
        ledger = new BudgetLedger(config.testBudget, { name: 'testBudget', setIn: setIn('testBudget') });
      const selection = settings().selection;
      if (selection) {
        const expected = selection[ctx.task.id];
        if (!expected || expected.id !== testId || expected.fixtureHash !== fixtureHash)
          throw Error('Rerun identity changed after preflight.');
      }
      const session = runBudgetEndpoint ? await startBudgetSession(runBudgetEndpoint) : undefined;
      const { capture, finalize } = testArtifacts(config);
      try {
        const testHash = await readFile(ctx.task.file.filepath, 'utf8').then(fingerprint, () => null);
        const report = await runTrials(
          async (env) => {
            env.budgets = [ledger];
            // An appeals-only cap counts appeals but doesn't put model calls under budget control.
            if (runBudgetEndpoint && session && hasRunBudgetLimits(config.runBudget))
              env.runBudget = {
                endpoint: runBudgetEndpoint,
                generation: session.generation,
                session,
                enforcement: config.runBudget.enforcement ?? 'hard',
              };
            const softErrors: unknown[] = [];
            const run: Run = async (agent, opts) => {
              let limits: Config;
              try {
                limits = resolveConfig(
                  config,
                  { mode: opts.mode ?? config.mode, budget: opts.budget ?? {} },
                  cli ?? {},
                );
                if (limits.mode === 'live') markLive(env);
                if (limits.mode === 'live' && (typeof agent === 'function' || !agent.capabilities?.live))
                  throw new ConfigurationError(liveCapabilityMessage(agent));
              } catch (error) {
                // Registered before it propagates, so a test that catches it still can't pass and the
                // remaining trials aren't scheduled (36-1, 36-3).
                if (error instanceof ConfigurationError) env.fault(error);
                throw error;
              }
              const signal = opts.signal ? AbortSignal.any([opts.signal, env.signal]) : env.signal;
              try {
                const result = await runAgent(
                  agent,
                  {
                    ...opts,
                    mode: limits.mode,
                    signal,
                    timeout: cli?.timeout ?? opts.timeout ?? config.timeout,
                    // Passed below, as a ledger that knows where each limit was set.
                    budget: undefined,
                    testId,
                    trial: env.trial,
                    trialId: env.trialId,
                    metadata: {
                      ...projectMeta,
                      ...metadata,
                      ...opts.metadata,
                      testHash,
                      fixtureHash,
                    },
                  },
                  { ...env, budgets: [...(env.budgets ?? []), new BudgetLedger(limits.budget, { setIn: setIn('budget', opts.budget) })] },
                );
                await capture(env, result);
                return result;
              } catch (error) {
                if (error instanceof ExecutionError) {
                  await capture(env, error.execution);
                  // A capture failure invalidates the attempt even if the test catches this error.
                  if (error.origin === 'evidence') env.fault(error);
                }
                throw error;
              }
            };
            const context = Object.assign(Object.create(ctx), env, {
              run,
              conversation: conversations(run),
              async soft(check: () => MaybePromise<void>) {
                try {
                  await check();
                } catch (error) {
                  softErrors.push(error);
                }
              },
            });
            await assertionScope.run(
              {
                findings: env.findings,
                signal: env.signal,
                redaction: config.redaction,
                evaluator,
                task,
                evaluationEnabled: config.evaluation,
                runBudget: env.runBudget,
                appeals:
                  runBudgetEndpoint && session
                    ? { endpoint: runBudgetEndpoint, generation: session.generation }
                    : undefined,
              },
              async () => fn(context),
            );
            for (const verdict of ['error', 'fail', 'inconclusive']) {
              const error = softErrors.find((e) => classify(e) === verdict);
              if (error) throw error;
            }
          },
          {
            ...config,
            timeout: trialLimit(config),
            signal: ctx.signal,
            setup,
            finalize,
          },
        );
        const configurationErrors = new Map<string, number>();
        for (const trial of report.trials)
          if (trial.configurationError && trial.error)
            configurationErrors.set(trial.error, (configurationErrors.get(trial.error) ?? 0) + 1);
        const stripConfigurationError = <T extends Attempt>(attempt: T): T => {
          if (!attempt.configurationError) return attempt;
          const { error: _error, ...rest } = attempt;
          return rest as T;
        };
        const summary: TestReport = {
          ...report,
          trials: report.trials.map((trial) => ({
            ...stripConfigurationError(trial),
            attempts: trial.attempts.map(stripConfigurationError),
          })),
          ...(configurationErrors.size ? { configurationErrors: Array.from(configurationErrors, ([message, blockedTrials]) => ({ message, blockedTrials })) } : {}),
          testId,
          ...(cliOverrides.length ? { cliOverrides } : {}),
          fixtureHash,
          // fileConcurrency only schedules files and state.ignore only shapes comparisons, so neither
          // changes what a test measures.
          configHash: fingerprint({
            ...hashedConfig,
            redaction: { keys: config.redaction.keys ?? [] },
          }),
          ...(datasetSelection ? { datasetSelection } : {}),
        };
        Object.assign(ctx.task.meta, {
          circuit: redactRecord(summary, config.redaction),
        });
        if (report.verdict === 'pass') return;
        // CLI reporters read grouped diagnostics from the report. Standalone Vitest needs them in the error.
        const details = [
          ...(cli ? [] : configurationErrors.keys()),
          ...report.trials
            .filter(t => t.verdict !== 'pass')
            .map(t => {
              const errors = [t.configurationError ? undefined : t.error, ...t.cleanupErrors].filter(Boolean);
              return errors.length ? 'Trial ' + t.trial + ' ' + errors.join(' | ') : '';
            }),
        ].filter(Boolean).join('\n');
        const message = String(
          redact(report.passed + '/' + report.planned + ' passed. ' + details, config.redaction),
        );
        if (report.verdict === 'inconclusive') throw new InconclusiveError(message);
        const error = Error(message);
        error.name = report.verdict === 'fail' ? 'CircuitFailure' : 'CircuitError';
        throw error;
      } finally {
        await session?.close();
      }
    }
    return { timeout, execute, registration: { caseId, fixtureHash } };
  }
  const api = (name: string, second: CircuitTestOptions | Callback, third?: Callback | number) => {
    const fn = typeof second === 'function' ? second : (third as Callback);
    const { timeout, execute, registration } = prepare(
      typeof second === 'function' ? (typeof third === 'number' ? { timeout: third } : {}) : second,
    );
    return register(name, { timeout, meta: registrationMeta(registration) }, async (ctx) => execute(ctx, fn));
  };
  function each<T>(input: readonly T[] | DatasetSelection<T>) {
    const selection = Array.isArray(input) ? undefined : (input as DatasetSelection<T>);
    const rows = (selection ? selection.rows : input) as readonly T[];
    return (name: string, fn: (row: T, context: CircuitFixtures & TestContext) => MaybePromise<void>) => {
      rows.forEach((row, index) => {
        const caseId =
          row && typeof row === 'object' && 'id' in row && typeof row.id === 'string'
            ? name + ' ' + row.id
            : undefined;
        const { timeout, execute, registration } = prepare({ fixture: row, caseId }, selection?.manifest);
        // Vitest formats all other placeholders; preserve the original row index.
        const title = name.replace(/%%/g, '__vitest_escaped_%__').replaceAll('%#', String(index))
          .replaceAll('%$', String(index + 1)).replaceAll('__vitest_escaped_%__', '%%');
        register.for([row])(title, { timeout, meta: registrationMeta(registration) },
          async (value, ctx) => execute(ctx, (context) => fn(value, context)));
      });
    };
  }
  function judge(selected: AnyJudge, options?: JudgeTestOptions) {
    const { project, cli } = settings();
    registerJudgeTests(
      {
        evaluationEnabled: resolveConfig(project ?? {}, suite, cli ?? {}).evaluation,
        group: (name, define) => describe(name, define),
        skip: (name) => base.skip(name, () => {}),
        afterAll: (callback) => afterAll(callback),
        // repeats is the judge-test knob, so trials and minPassRate can't multiply or decide it.
        test(name, testOptions, callback) {
          const { timeout, execute, registration } = prepare(testOptions, undefined, { trials: 1, minPassRate: 1 });
          register(name, { timeout, meta: registrationMeta(registration) }, async (ctx) =>
            execute(ctx, (context) => callback(context)),
          );
        },
      },
      selected,
      options,
    );
  }
  return Object.assign(api, { each, judge });
}
type NativeFixtures = Pick<CircuitFixtures, 'tools' | 'model' | 'run' | 'conversation'>;
// Created on first use: Vitest can only extend `test` during a test run, and scripts import this file too.
let native: TestAPI<NativeFixtures> | undefined;
const createNative = () => base.extend<NativeFixtures>({
  tools: async ({}, use) => use(createEnvironment().tools),
  model: async ({}, use) => use(createEnvironment().model),
  run: async ({ tools, model, task }, use) =>
    use((agent, opts) => runAgent(agent, { ...opts, testId: task.id }, { tools, model })),
  conversation: async ({ run }, use) => use(conversations(run)),
});
/** Vitest's own `test.extend` or `test.for`, which Circuit's run budget can't cover. */
function nativeMethod<K extends 'extend' | 'for'>(name: K) {
  return ((...args: never[]) => {
    const { runBudgetEndpoint, project } = settings();
    if (runBudgetEndpoint && hasRunBudgetLimits(project?.runBudget ?? {}))
      throw Error('test.' + name + ' is unsupported with runBudget; use Circuit tests.');
    native ??= createNative();
    return Reflect.apply(native[name], native, args);
  }) as TestAPI<NativeFixtures>[K];
}
const nativeExtend = nativeMethod('extend');
const nativeFor = nativeMethod('for');
export type TestRegistration = CircuitTest & {
  skip: CircuitTest;
  only: CircuitTest;
  concurrent: CircuitTest;
  extend: TestAPI<NativeFixtures>['extend'];
  for: TestAPI<NativeFixtures>['for'];
  todo: typeof base.todo;
};
export function suiteTest(options: CircuitConfig = {}): TestRegistration {
  const api = configured(options, base);
  return Object.assign(api, {
    skip: configured(options, base.skip),
    only: configured(options, base.only),
    concurrent: configured(options, base.concurrent),
    extend: nativeExtend,
    for: nativeFor,
    todo: base.todo,
  });
}
export const test = suiteTest();
