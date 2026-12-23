import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  createVitest,
  parseCLI,
  startVitest,
  type Reporter,
  type TestCase,
  type TestModule,
  type Vitest,
} from 'vitest/node';
import { circuitExclude } from '../test-files.js';
import type { WorkerSettings } from '../worker-settings.js';
import { provideSettings } from './vitest-settings.js';
import { readCircuitMeta } from './vitest-task.js';
import type {
  RunHandle,
  RunListener,
  RunnerCase,
  RunnerOptions,
  RunnerResult,
  RunnerSelection,
  TestRunner,
} from './types.js';

// By default, Vitest finds tests by reading the code. Only running a file registers its cases with Circuit.
const runFiles = { staticParse: false };

type VitestOptions = ReturnType<typeof parseCLI>['options'];

function toCase(test: TestCase): RunnerCase {
  const suites: string[] = [];
  for (let parent = test.parent; parent.type === 'suite'; parent = parent.parent) suites.unshift(parent.name);
  const result = test.result(),
    meta = readCircuitMeta(test.meta());
  return {
    id: test.id,
    project: test.project.config.name ?? '',
    file: test.module.moduleId,
    suites,
    name: test.name,
    fullName: test.fullName,
    line: test.location?.line,
    mode: test.options.mode,
    state: result.state,
    durationMs: test.diagnostic()?.duration,
    errors: result.errors?.map((e) => ({ name: e.name, message: e.message })) ?? [],
    registration: meta.circuitRegistration,
    report: meta.circuit,
  };
}

/** Names the test file, when it is known. An error that a file throws while it loads often doesn't. */
const inFile = (file: string | undefined, message: string) => (file ? file + ': ' : '') + message;

function toResult(modules: readonly TestModule[], unhandled: readonly unknown[], tests?: Map<RunnerCase, TestCase>) {
  const result: RunnerResult = {
    cases: [],
    errors: unhandled.map((e) => {
      // Vitest adds the path to an error that it catches in a worker.
      const error = e as (Error & { VITEST_TEST_PATH?: string }) | undefined;
      return inFile(error?.VITEST_TEST_PATH, String(error?.message ?? e));
    }),
  };
  for (const module of modules) {
    for (const suite of [module, ...module.children.allSuites()])
      for (const error of suite.errors()) result.errors.push(inFile(module.moduleId, error.message ?? 'Suite failed'));
    for (const test of module.children.allTests()) {
      const item = toCase(test);
      tests?.set(item, test);
      result.cases.push(item);
    }
  }
  return result;
}

/** Maps Circuit's settings onto Vitest's own options. Exported for tests. */
export function vitestOptions({ args, include, exclude, fileConcurrency }: RunnerOptions) {
  const { filter, options } = parseCLI(['vitest', ...args]);
  const watch = !!options.watch;
  options.watch = watch;
  options.run = !watch;
  options.includeTaskLocation = true;
  if (include.length) options.include = include;
  if (exclude.length) options.exclude = exclude;
  if (fileConcurrency !== undefined) {
    options.maxWorkers = fileConcurrency;
    if (fileConcurrency === 1) options.fileParallelism = false;
  }
  return { filter, options };
}

/**
 * Vitest passes CLI `include` and `exclude` to the root config only, not to the projects of a
 * root `projects` config. This gives every project Circuit's files before Vitest looks for test
 * files, so each package's Circuit tests run under that package's own config. A project keeps its
 * own excludes and gets Circuit's too, except one that would hide Circuit's own files: exactly
 * `circuitExclude` or one of Circuit's include globs. That's how a package keeps Circuit files out
 * of plain `vitest`, which can't pass `--exclude` on to projects either. Safe to apply more than once.
 */
function scopeProjects(vitest: Vitest, { include, exclude }: Pick<RunnerOptions, 'include' | 'exclude'>) {
  for (const { config } of vitest.projects) {
    if (include.length) config.include = [...include];
    const own = config.exclude.filter((pattern) => pattern !== circuitExclude && !include.includes(pattern));
    config.exclude = [...new Set([...own, ...exclude])];
  }
}

function reporterFor(listener: () => RunListener | undefined): Reporter {
  return {
    async onTestRunStart() {
      await listener()?.onRunStart?.();
    },
    async onTestRunEnd(modules, errors, reason) {
      await listener()?.onRunEnd(toResult(modules, errors), reason === 'interrupted');
    },
  };
}

class VitestRunner implements TestRunner {
  readonly watch: boolean;
  readonly namePattern?: string | RegExp;
  private readonly filter: string[];
  private readonly options: VitestOptions;
  private readonly settings: RunnerOptions;
  /** Every context that is open and not yet closed by its handle. */
  private readonly contexts = new Set<Vitest>();
  private workerSettings: WorkerSettings = {};

  constructor(settings: RunnerOptions) {
    const { filter, options } = vitestOptions(settings);
    this.filter = filter;
    this.options = options;
    this.settings = settings;
    this.watch = !!options.watch;
    this.namePattern = options.testNamePattern;
  }

  setWorkerSettings(settings: WorkerSettings) {
    this.workerSettings = settings;
    for (const ctx of this.contexts) provideSettings(ctx, settings);
  }

  /** Gives an open context Circuit's files and settings. */
  private prepare(ctx: Vitest) {
    this.contexts.add(ctx);
    scopeProjects(ctx, this.settings);
    provideSettings(ctx, this.workerSettings);
  }

  private async open(options: VitestOptions) {
    const ctx = await createVitest('test', { ...options, watch: false, silent: true });
    // collect() never calls a reporter's onInit, so prepare the context here.
    this.prepare(ctx);
    return ctx;
  }

  collect(scope: 'selected'): Promise<RunnerSelection>;
  collect(scope: 'all'): Promise<RunnerResult>;
  async collect(scope: 'selected' | 'all'): Promise<RunnerResult | RunnerSelection> {
    if (scope === 'all') {
      const ctx = await this.open({ ...this.options, project: undefined, testNamePattern: undefined, reporters: [] });
      const { testModules, unhandledErrors } = await ctx.collect([], runFiles);
      return toResult(testModules, unhandledErrors);
    }
    const tests = new Map<RunnerCase, TestCase>(),
      target: { listener?: RunListener } = {};
    const ctx = await this.open({ ...this.options, reporters: [reporterFor(() => target.listener)] });
    const { testModules, unhandledErrors } = await ctx.collect(this.filter, runFiles);
    return {
      ...toResult(testModules, unhandledErrors, tests),
      runCases: (cases, listener) => runSelected(ctx, tests, target, cases, listener),
    };
  }

  async run(listener: RunListener): Promise<RunHandle> {
    const ctx = await startVitest('test', this.filter, {
      ...this.options,
      // Called before Vitest looks for test files, and in watch mode again after a config change.
      reporters: [{ onInit: (vitest) => this.prepare(vitest) }, reporterFor(() => listener)],
      silent: true,
    });
    // A single run closes its own context. In watch mode the handle closes it.
    if (!ctx) return { close: async () => {} };
    if (!this.watch) this.contexts.delete(ctx);
    return {
      close: async () => {
        this.contexts.delete(ctx);
        await ctx.close();
      },
    };
  }

  async close() {
    const open = [...this.contexts];
    this.contexts.clear();
    await Promise.all(open.map((ctx) => ctx.close()));
  }
}

/** Runs the given cases from one selection, grouped by test file. */
async function runSelected(
  ctx: Vitest,
  tests: ReadonlyMap<RunnerCase, TestCase>,
  target: { listener?: RunListener },
  cases: readonly RunnerCase[],
  listener: RunListener,
) {
  const byModule = new Map<TestModule, TestCase[]>();
  for (const item of cases) {
    const test = tests.get(item);
    if (!test) throw Error('Case was not collected by this runner: ' + item.fullName);
    const group = byModule.get(test.module);
    if (group) group.push(test);
    else byModule.set(test.module, [test]);
  }
  target.listener = listener;
  await ctx.runTestSpecifications([...byModule].map(([module, group]) => module.toTestSpecification(group)));
}

export function createVitestRunner(options: RunnerOptions): TestRunner {
  return new VitestRunner(options);
}

/** Prints the help of the Vitest that Circuit runs, which may not be on the user's PATH. */
export function printVitestHelp() {
  const pkg = createRequire(import.meta.url).resolve('vitest/package.json');
  const bin = JSON.parse(readFileSync(pkg, 'utf8')).bin;
  const entry = join(dirname(pkg), typeof bin === 'string' ? bin : bin.vitest);
  process.stdout.write(execFileSync(process.execPath, [entry, '--help'], { encoding: 'utf8', windowsHide: true }));
}
