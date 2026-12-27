import { connectRunBudget } from './run-budget-ipc.js';
import { describe, test as base, type TestContext } from 'vitest';
import { readFile } from 'node:fs/promises';
import { stableId } from './identity.js';
import { configHash } from './config-hash.js';
import { registrationMeta, taskPath } from './runner/vitest-task.js';
import { readableError } from './readable-error.js';
import { snapshot } from './plain-json.js';
import {
  BudgetLedger,
  ExecutionError,
  fingerprint,
  runAgent,
  type Budget,
  type MaybePromise,
  type Metadata,
} from './core.js';
import { conversations, type Run } from './conversation.js';
import { workerSettings } from './runner/vitest-settings.js';
import { testArtifacts } from './test-artifacts.js';
import type { Evaluator } from './evaluation.js';
import { redact, redactRecord } from './redaction.js';
import { assertionScope, InconclusiveError, type AssertionScope } from './matchers.js';
import { resolveConfig, type CircuitConfig, type Config } from './config.js';
import { markLive } from './unused-scripts.js';
import {
  classify,
  ConfigurationError,
  runTrials,
  type Attempt,
  type TrialEnvironment,
  type TrialReport,
} from './trials.js';
import { liveCapabilityMessage } from './internal.js';
import { testLimit, trialLimit } from './trial-limits.js';
import { budgetSources } from './budget-ledger.js';
import { hasRunBudgetLimits } from './run-budget.js';
import { registerJudgeTests, type JudgeTestOptions } from './judge-tests.js';
import type { AnyJudge } from './judge-shape.js';
// The main entry point is these three entry points and the names below. Each lists its exports, so adding
// an export to another source file never makes it public. tests/exports.test.ts holds the lists.
export * from './core.js';
export * from './evidence.js';
export * from './config.js';
export {
  defineMatcher,
  expect,
  findingsFor,
  InconclusiveError,
  type Finding,
  type Gap,
  type MatchResult,
  type Schema,
  type Verdict,
} from './matchers.js';
export {
  ConfigurationError,
  InfrastructureError,
  isInfrastructureError,
  runTrials,
  type Attempt,
  type Cleanup,
  type TrialEnvironment,
  type TrialOptions,
  type TrialOutcome,
  type TrialReport,
  type UnusedScripts,
} from './trials.js';
export type { ChatOptions, Conversation, Run } from './conversation.js';
export { dataset, loadDataset, selectDataset, type DatasetCase, type DatasetSelectionOptions } from './datasets.js';
export { type JudgeTestOptions } from './judge-tests.js';
export { judgeAgreement } from './judge-case-run.js';
export {
  appendJudgeCases,
  defaultCaseFile,
  parseJudgeCase,
  parseJudgeCases,
  readJudgeCases,
  type AppendJudgeCasesOptions,
  type JudgeCase,
} from './judge-cases.js';
export {
  lintJudgeCases,
  type JudgeCaseConflict,
  type JudgeCaseLint,
  type LabeledCase,
} from './judge-case-conflicts.js';

export interface CircuitFixtures extends TrialEnvironment {
  run: Run;
  conversation: ReturnType<typeof conversations>;
  soft(check: () => MaybePromise<void>): Promise<void>;
  /**
   * Keeps a copy of a file, such as a log or a screenshot, with the evidence of a trial that doesn't
   * pass. Copies the file as it is now, without redaction, and leaves the original alone.
   */
  attach(path: string): Promise<void>;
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
}
/** Options for every row. A row is its own fixture, and its case ID comes from the name and the row's `id`. */
export type CircuitEachOptions = Omit<CircuitTestOptions, 'caseId' | 'fixture'>;
type RegisterRows<Row> = (
  name: string,
  callback: (row: Row, ctx: CircuitFixtures & TestContext) => MaybePromise<void>,
) => void;
export interface CircuitEach {
  <T>(rows: readonly T[], options?: CircuitEachOptions): RegisterRows<T>;
}
export interface CircuitTest {
  (name: string, callback: Callback, timeout?: number): void;
  (name: string, options: CircuitTestOptions, callback: Callback): void;
  each: CircuitEach;
  /** The same as `each`. Vitest has both; here neither spreads an array row over the arguments. */
  for: CircuitEach;
  /**
   * Turns each reviewed case in the judge's case file (default `judges/<name>/cases.jsonl`) into a
   * test that passes when the judge gives the expected verdict. Unreviewed cases are skipped.
   */
  judge(judge: AnyJudge, options?: JudgeTestOptions): void;
}
type PinnedSettings = Pick<Config, 'trials' | 'minPassRate'>;

function isPlainJson(value: unknown): boolean {
  try {
    snapshot(value);
    return true;
  } catch {
    return false;
  }
}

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

function configured(suite: CircuitConfig, register: typeof base.skip): CircuitTest {
  /** `pinned` settings win over every layer, the CLI's included. Judge tests pin one trial. */
  /** `row` is the number of a `test.each` row, which is its test's fixture even when it is `undefined`. */
  function prepare(options: CircuitTestOptions, pinned?: PinnedSettings, row?: number) {
    const { caseId, fixture, metadata, evaluator, task, setup, ...local } = options;
    const { project, cli, root, metadata: projectMeta, runBudgetEndpoint } = workerSettings();
    if (suite.runBudget || local.runBudget) throw Error('runBudget must be configured at project scope.');
    if (suite.state || local.state) throw Error('state must be configured at project scope.');
    if (suite.fileConcurrency !== undefined || local.fileConcurrency !== undefined)
      throw Error('fileConcurrency must be configured at project scope or with --file-concurrency.');
    const config = { ...resolveConfig(project ?? {}, suite, local, cli ?? {}), ...pinned };
    const cliOverrides = collectCliOverrides(suite, local, cli, pinned);
    let fixtureHash = metadata?.fixtureHash ?? null;
    // Reported by the test itself. Thrown here, it would take every test in the file with it.
    let unusable: Error | undefined;
    try {
      if (row !== undefined || fixture !== undefined) fixtureHash = fingerprint(fixture);
    } catch (error) {
      fixtureHash = null;
      const name = row === undefined ? 'The fixture' : 'Row ' + row;
      unusable = Error(name + " can't be used. " + readableError(error));
    }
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
      if (unusable) throw unusable;
      // Checked here, not at registration: circuit list registers tests with no run budget to connect to.
      if (!runBudgetEndpoint && hasRunBudgetLimits(config.runBudget))
        throw Error('runBudget needs the Circuit CLI. Run the tests with circuit test.');
      const testId = stableId(taskPath(ctx.task), caseId, root),
        ledger = new BudgetLedger(config.testBudget, { name: 'testBudget', setIn: setIn('testBudget') });
      const selection = workerSettings().selection;
      if (selection) {
        const expected = selection[ctx.task.id];
        if (!expected || expected.id !== testId || expected.fixtureHash !== fixtureHash)
          throw Error('Rerun identity changed after preflight.');
      }
      const { capture, attach, finalize } = testArtifacts(config);
      const testHash = await readFile(ctx.task.file.filepath, 'utf8').then(fingerprint, () => null);
      const report = await runTrials(
        async (env) => {
          env.budgets = [ledger];
          if (runBudgetEndpoint) env.runBudget = connectRunBudget(runBudgetEndpoint);
          const softErrors: unknown[] = [];
          const running: NonNullable<AssertionScope['running']> = new Set();
          const run: Run = async (agent, opts) => {
            let limits: Config;
            try {
              limits = resolveConfig(config, { mode: opts.mode ?? config.mode, budget: opts.budget ?? {} }, cli ?? {});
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
                {
                  ...env,
                  budgets: [
                    ...(env.budgets ?? []),
                    new BudgetLedger(limits.budget, { setIn: setIn('budget', opts.budget) }),
                  ],
                },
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
            attach: (path: string) => attach(env, path),
            async soft(check: () => MaybePromise<void>) {
              const call = { name: 'soft' };
              running.add(call);
              try {
                await check();
              } catch (error) {
                softErrors.push(error);
              } finally {
                running.delete(call);
              }
            },
          });
          await assertionScope.run(
            {
              findings: env.findings,
              running,
              signal: env.signal,
              redaction: config.redaction,
              evaluator,
              task,
              evaluationEnabled: config.evaluation,
              runBudget: env.runBudget,
            },
            async () => fn(context),
          );
          // Its result would come after the verdict, so a failed check would count as passed.
          for (const { name } of running)
            softErrors.push(
              Error(`${name} was not awaited, so its result is lost. Await it, and the function that calls it.`),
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
      const stripConfigurationError = <T extends Pick<Attempt, 'configurationError' | 'error'>>(attempt: T): T => {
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
        ...(configurationErrors.size
          ? {
              configurationErrors: Array.from(configurationErrors, ([message, blockedTrials]) => ({
                message,
                blockedTrials,
              })),
            }
          : {}),
        testId,
        ...(cliOverrides.length ? { cliOverrides } : {}),
        fixtureHash,
        configHash: configHash(config),
      };
      Object.assign(ctx.task.meta, {
        circuit: redactRecord(summary, config.redaction),
      });
      if (report.verdict === 'pass') return;
      // CLI reporters read grouped diagnostics from the report. Standalone Vitest needs them in the error.
      const details = [
        ...(cli ? [] : configurationErrors.keys()),
        ...report.trials
          .filter((t) => t.verdict !== 'pass')
          .map((t) => {
            const errors = [t.configurationError ? undefined : t.error, ...t.cleanupErrors].filter(Boolean);
            return errors.length ? 'Trial ' + t.trial + ' ' + errors.join(' | ') : '';
          }),
      ]
        .filter(Boolean)
        .join('\n');
      const message = String(redact(report.passed + '/' + report.planned + ' passed. ' + details, config.redaction));
      if (report.verdict === 'inconclusive') throw new InconclusiveError(message);
      const error = Error(message);
      error.name = report.verdict === 'fail' ? 'CircuitFailure' : 'CircuitError';
      throw error;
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
  function each<T>(rows: readonly T[], options: CircuitEachOptions = {}) {
    return (
      name: string,
      fn: (row: T, context: CircuitFixtures & TestContext) => MaybePromise<void>,
      ...rest: unknown[]
    ) => {
      // Vitest takes options before the callback, or a timeout after it. Both would be lost here.
      if (typeof fn !== 'function' || rest.length)
        throw Error('Pass the options, such as timeout, with the rows: test.each(rows, options)(name, callback).');
      rows.forEach((row, index) => {
        // Checked before anything reads the row: a getter that throws would take the whole file with it.
        const usable = isPlainJson(row);
        const caseId =
          usable && row && typeof row === 'object' && 'id' in row && typeof row.id === 'string'
            ? name + ' ' + row.id
            : undefined;
        const { timeout, execute, registration } = prepare({ ...options, fixture: row, caseId }, undefined, index + 1);
        // Vitest formats all other placeholders; preserve the original row index.
        const title = name
          .replace(/%%/g, '__vitest_escaped_%__')
          .replaceAll('%#', String(index))
          .replaceAll('%$', String(index + 1))
          .replaceAll('__vitest_escaped_%__', '%%');
        const testOptions = { timeout, meta: registrationMeta(registration) };
        // Vitest would read an unusable row to format the title, so it doesn't get the row.
        if (!usable)
          return register(title + ' (row ' + (index + 1) + ')', testOptions, async (ctx) => execute(ctx, () => {}));
        register.for([row])(title, testOptions, async (value, ctx) => execute(ctx, (context) => fn(value, context)));
      });
    };
  }
  function judge(selected: AnyJudge, options?: JudgeTestOptions) {
    const { project, cli } = workerSettings();
    registerJudgeTests(
      {
        evaluationEnabled: resolveConfig(project ?? {}, suite, cli ?? {}).evaluation,
        group: (name, define) => describe(name, define),
        skip: (name) => base.skip(name, () => {}),
        // repeats is the judge-test knob, so trials and minPassRate can't multiply or decide it.
        test(name, testOptions, callback) {
          const { timeout, execute, registration } = prepare(testOptions, { trials: 1, minPassRate: 1 });
          register(name, { timeout, meta: registrationMeta(registration) }, async (ctx) =>
            execute(ctx, (context) => callback(context)),
          );
        },
      },
      selected,
      options,
    );
  }
  return Object.assign(api, { each, for: each, judge });
}
/**
 * Vitest's fixtures run once around a plain test, so trials, evidence and reports would be skipped
 * without a word. The types leave `extend` out; this is for JavaScript and older tests.
 */
function extend(): never {
  throw Error(
    "test.extend is unsupported: Vitest runs those tests once, without Circuit's trials, settings or report. Use the setup option and onCleanup, or import test from vitest for a plain test.",
  );
}
export type TestRegistration = CircuitTest & {
  skip: CircuitTest;
  only: CircuitTest;
  concurrent: CircuitTest;
  todo: typeof base.todo;
};
export function suiteTest(options: CircuitConfig = {}): TestRegistration {
  const api = configured(options, base);
  const registration = Object.assign(api, {
    skip: configured(options, base.skip),
    only: configured(options, base.only),
    concurrent: configured(options, base.concurrent),
    todo: base.todo,
  });
  return Object.assign(registration, { extend });
}
export const test = suiteTest();
