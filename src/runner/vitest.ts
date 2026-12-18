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
import { manifest } from '../package.js';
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
    errors: result.errors?.map((e) => ({ name: e.name, message: e.message })) ?? [],
    registration: meta.circuitRegistration,
    report: meta.circuit,
  };
}

function toResult(modules: readonly TestModule[], unhandled: readonly unknown[], tests?: Map<RunnerCase, TestCase>) {
  const result: RunnerResult = {
    cases: [],
    errors: unhandled.map((e) => String((e as Error)?.message ?? e)),
  };
  for (const module of modules) {
    for (const suite of [module, ...module.children.allSuites()])
      for (const error of suite.errors()) result.errors.push(error.message ?? 'Suite failed');
    for (const test of module.children.allTests()) {
      const item = toCase(test);
      tests?.set(item, test);
      result.cases.push(item);
    }
  }
  return result;
}

/** Maps Circuit's settings onto Vitest's own options. Exported for tests. */
export function vitestOptions({ args, include, exclude, fileConcurrency, isolation }: RunnerOptions) {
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
  if (isolation === 'process') {
    options.pool = 'forks';
    options.isolate = true;
  }
  return { filter, options };
}

function reporterFor(listener: () => RunListener | undefined): Reporter {
  return {
    onTestRunStart() {
      listener()?.onRunStart?.();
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
  /** Every context that is open and not yet closed by its handle. */
  private readonly contexts = new Set<Vitest>();

  constructor(settings: RunnerOptions) {
    const { filter, options } = vitestOptions(settings);
    this.filter = filter;
    this.options = options;
    this.watch = !!options.watch;
    this.namePattern = options.testNamePattern;
  }

  private async open(options: VitestOptions) {
    const ctx = await createVitest('test', { ...options, watch: false, silent: true });
    this.contexts.add(ctx);
    return ctx;
  }

  collect(scope: 'selected'): Promise<RunnerSelection>;
  collect(scope: 'all'): Promise<RunnerResult>;
  async collect(scope: 'selected' | 'all'): Promise<RunnerResult | RunnerSelection> {
    if (scope === 'all') {
      const ctx = await this.open({ ...this.options, project: undefined, testNamePattern: undefined, reporters: [] });
      const { testModules, unhandledErrors } = await ctx.collect([]);
      return toResult(testModules, unhandledErrors);
    }
    const tests = new Map<RunnerCase, TestCase>(),
      target: { listener?: RunListener } = {};
    const ctx = await this.open({ ...this.options, reporters: [reporterFor(() => target.listener)] });
    const { testModules, unhandledErrors } = await ctx.collect(this.filter);
    return {
      ...toResult(testModules, unhandledErrors, tests),
      runCases: (cases, listener) => runSelected(ctx, tests, target, cases, listener),
    };
  }

  async run(listener: RunListener): Promise<RunHandle> {
    const ctx = await startVitest('test', this.filter, {
      ...this.options,
      reporters: [reporterFor(() => listener)],
      silent: true,
    });
    // A single run closes its own context. In watch mode the handle closes it.
    if (!ctx) return { close: async () => {} };
    this.contexts.add(ctx);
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

/** Warns when the project's own Vitest is a different major than the one Circuit runs. */
export function warnOnVitestMismatch() {
  try {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const theirs = pkg.devDependencies?.vitest ?? pkg.dependencies?.vitest;
    const ours = manifest.dependencies?.vitest;
    const major = (range?: string) => range?.match(/\d+/)?.[0];
    const [a, b] = [major(theirs), major(ours)];
    // Skip ranges with no version number, such as workspace:*, catalog: or latest.
    if (a && b && a !== b)
      console.warn(
        'Note: this project uses vitest ' +
          theirs +
          ' and Circuit runs vitest ' +
          ours +
          '. Keep *.circuit.test.ts out of your own Vitest run with --exclude. See https://brianrhenderson.github.io/circuit-cli/guide/quickstart#next-to-an-existing-vitest-suite',
      );
  } catch {}
}

/** Prints the help of the Vitest that Circuit runs, which may not be on the user's PATH. */
export function printVitestHelp() {
  const pkg = createRequire(import.meta.url).resolve('vitest/package.json');
  const bin = JSON.parse(readFileSync(pkg, 'utf8')).bin;
  const entry = join(dirname(pkg), typeof bin === 'string' ? bin : bin.vitest);
  process.stdout.write(execFileSync(process.execPath, [entry, '--help'], { encoding: 'utf8', windowsHide: true }));
}
