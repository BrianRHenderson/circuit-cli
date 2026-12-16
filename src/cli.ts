#!/usr/bin/env node
import { redactRecord } from './redaction.js';
import { startBudgetCoordinator } from './run-budget-ipc.js';
import { manifest } from './package.js';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfigFromFile } from 'vite';
import { createVitest, parseCLI, startVitest, type Reporter } from 'vitest/node';
import { resolveConfig, defineConfig, type CircuitConfig, type Config } from './config.js';
import {
  iterateExecutions,
  loadExecutions,
  redact,
  replayExecution,
  safeEvidence,
  type Redaction,
} from './evidence.js';
import { fingerprint, serializeError } from './records.js';
import {
  applyBaselineChecks,
  collectReport,
  compareBaseline,
  exitCode,
  junit,
  saveBaseline,
  terminal,
} from './report.js';
import { classify } from './trials.js';
import type { Verdict } from './matchers.js';
import { parseRerun, selectRerun } from './rerun.js';
import { stableCaseId, type Registration } from './identity.js';
import { compareTraces } from './trace-diff.js';
import { needsBudgetCoordinator } from './run-budget.js';
import { generateCommand } from './commands/generate.js';
import { reviewCommand } from './commands/review.js';

const args = process.argv.slice(2),
  command = args.shift() ?? 'test';
let redaction: Redaction = {};
function take(name: string) {
  const i = args.findIndex((a) => a === name || a.startsWith(name + '='));
  if (i < 0) return;
  const flag = args.splice(i, 1)[0]!;
  const value = flag === name ? args.splice(i, 1)[0] : flag.slice(name.length + 1);
  if (!value || value.startsWith('--')) throw Error('Missing value for ' + name);
  return value;
}
function flag(name: string) {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}
const usage = `Usage: circuit <command> [options]

Commands:
  init                       Create circuit.config.ts
  test [files] [options]     Run Circuit tests (the default command)
  list [files]               List tests without running them
  inspect <file>             Print a saved execution, with redaction applied
  replay <file|dir> --check <module.mjs> [--reporter json]
                             Re-check saved executions without calling the agent
  diff <left> <right>        Compare two saved executions
  generate --judge <name>    Write unreviewed judge cases with a generator model
  review --judge <name>      Accept, flip, skip or delete unreviewed judge cases

Run circuit help <command> for a command's options.`;
const generateUsage = `Usage: circuit generate --judge <name> [options]

Writes good and bad variants of real outputs as unreviewed cases in the judge's case file.
Never runs during circuit test.

Options:
  --judge <name>                 The judge to generate cases for (required)
  --from <path>                  Seed recordings (file or directory) or a case file
                                 (default: the reviewed cases in the judge's case file)
  --variants <n>                 Variants per seed and criterion (default 3)
  --criterion <key>              Only this rubric entry (repeatable)
  --out <path>                   Case file (default judges/<name>/cases.jsonl)
  --generator <provider>:<model> Overrides generator in circuit.config.ts for this run
  --max-calls <n>                Refuse to start above this many generator calls
  --env-file <path>              Load environment variables (API keys) first
  --circuit-config <path>        Config file (default circuit.config.ts)

Review the new cases with circuit review --judge <name>.`;
const reviewUsage = `Usage: circuit review --judge <name> [--cases <path>]

Shows each unreviewed case in a judge's case file with its proposed verdict, then asks:
  a  accept the verdict and mark the case reviewed
  f  flip it between pass and fail, and mark the case reviewed
  s  skip it for now
  d  delete the case
  q  stop and save the answers so far

Options:
  --judge <name>   Review judges/<name>/cases.jsonl
  --cases <path>   Review another case file

Answers can be piped on stdin, one per line. The end of input counts as q.`;
const testUsage = `Usage: circuit test [files] [options]

Circuit options:
  --mode mock|live           Run mode for every test
  --trials <n>               Trials per test (overrides test options)
  --min-pass-rate <0-1>      Pass rate a test needs
  --concurrency <n>          Trials of one test running at once
  --file-concurrency <n>     Test files running at once (use 1 for one local model)
  --timeout <ms>             Per-execution timeout
  --retries <n>              Extra attempts for infrastructure errors
  --reporter <list>          terminal, json, junit (comma-separated)
  --outputFile <path>        Write the machine reporter to a file
  --save-baseline <name>     Save results as a baseline
  --compare <name>           Compare with a saved baseline
  --rerun <report.json>      Rerun failed cases from a JSON report
    --include-errors, --include-inconclusive, --allow-fallback-ids
  --env-file <path>          Load environment variables before the run
  --circuit-config <path>    Config file (default circuit.config.ts)

Other options pass through to Vitest, for example -t <pattern>, --watch, --project <name>
and --no-file-parallelism. Run npx vitest --help to list them.`;
/** Loads a dotenv file into process.env before config and test files are evaluated. */
function loadEnvFile() {
  const file = take('--env-file');
  if (file === undefined) return;
  if (!existsSync(file)) throw Error('Missing ' + file);
  process.loadEnvFile(file);
}
/** Warns when the project's own Vitest is a different major than the one Circuit runs. */
function warnOnVitestMismatch() {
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
async function configFile() {
  const file = take('--circuit-config') ?? 'circuit.config.ts';
  if (!existsSync(file)) {
    if (file !== 'circuit.config.ts') throw Error('Missing ' + file);
    return {};
  }
  const loaded = await loadConfigFromFile({ mode: 'test', command: 'serve' }, resolve(file));
  return defineConfig(loaded?.config as CircuitConfig);
}
async function provenance() {
  let gitCommit = null;
  try {
    gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {}
  const lock = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'].find((p) => existsSync(p));
  const application = existsSync('package.json')
    ? (JSON.parse(await readFile('package.json', 'utf8')).version ?? null)
    : null;
  return {
    application,
    gitCommit,
    lockHash: lock ? fingerprint(await readFile(lock, 'utf8')) : null,
  };
}
async function main() {
  if (command === 'init') {
    await writeFile(
      'circuit.config.ts',
      "import { defineConfig } from '" +
        manifest.name +
        "/config';\n\nexport default defineConfig({ artifacts: 'on-failure' });\n",
      { flag: 'wx' },
    );
    console.log('Created circuit.config.ts');
    warnOnVitestMismatch();
    return;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    const topics: Record<string, string> = { test: testUsage, generate: generateUsage, review: reviewUsage };
    console.log(topics[args[0] ?? ''] ?? usage);
    return;
  }
  if ((command === 'test' || command === 'list') && (args.includes('--help') || args.includes('-h'))) {
    console.log(testUsage);
    return;
  }
  if ((command === 'generate' || command === 'review') && (args.includes('--help') || args.includes('-h'))) {
    console.log(command === 'generate' ? generateUsage : reviewUsage);
    return;
  }
  loadEnvFile();
  const project = await configFile();
  redaction = project.redaction ?? {};
  if (command === 'generate') {
    const judge = take('--judge');
    if (!judge) throw Error('Specify --judge <name>. Run circuit generate --help.');
    const criteria: string[] = [];
    for (let key = take('--criterion'); key !== undefined; key = take('--criterion')) criteria.push(key);
    const number = (value?: string) => (value === undefined ? undefined : Number(value));
    const options = {
      judge,
      from: take('--from'),
      variants: number(take('--variants')),
      criteria,
      out: take('--out'),
      generator: take('--generator'),
      maxCalls: number(take('--max-calls')),
      project,
    };
    if (args.length) throw Error('Unknown option ' + args[0] + '. Run circuit generate --help.');
    await generateCommand(options);
    return;
  }
  if (command === 'review') {
    const options = { judge: take('--judge'), cases: take('--cases') };
    if (args.length) throw Error('Unknown option ' + args[0] + '. Run circuit review --help.');
    await reviewCommand(options);
    return;
  }
  if (command === 'diff') {
    const [left, right] = args;
    if (!left || !right || args.length !== 2) throw Error('Specify exactly two execution artifacts.');
    const [a, b] = await Promise.all([loadExecutions(left), loadExecutions(right)]);
    if (a.length !== 1 || b.length !== 1) throw Error('Expected one execution per artifact.');
    const result = compareTraces(a[0]!, b[0]!, redaction);
    console.log(JSON.stringify(redactRecord(result, redaction), null, 2));
    process.exitCode = exitCode([result.verdict]);
    return;
  }
  if (command === 'inspect' || command === 'replay') {
    const check = take('--check'),
      reporter = command === 'replay' ? take('--reporter') : undefined,
      file = args.shift();
    if (!file || args.length) throw Error('Specify an execution artifact.');
    if (reporter && reporter !== 'json') throw Error('Replay supports only --reporter json.');
    const callback =
      command === 'replay' && check ? (await import(pathToFileURL(resolve(check)).href)).default : undefined;
    if (command === 'replay' && typeof callback !== 'function')
      throw Error('Replay needs --check module.mjs exporting a default assertion or evaluator function.');
    const info = await lstat(file);
    if (command === 'replay' && info.isSymbolicLink() && (await stat(file)).isDirectory())
      throw Error('Replay does not follow symbolic links to directories.');
    if (command === 'replay' && info.isDirectory()) {
      const results: {
        source: string;
        line: number | null;
        verdict: Verdict;
        id?: string;
        mode?: string;
        value?: unknown;
        error?: string;
      }[] = [];
      for await (const row of iterateExecutions(file)) {
        const source = String(redact(row.source, redaction));
        if ('error' in row) {
          results.push({
            source,
            line: row.line,
            verdict: 'error',
            error: row.error,
          });
          continue;
        }
        let id: string | undefined;
        try {
          const record = safeEvidence(row.record, redaction);
          id = record.id;
          const value = await callback(replayExecution(record));
          const verdict = value === false ? 'fail' : (value?.verdict ?? 'pass');
          if (!['pass', 'fail', 'inconclusive', 'error'].includes(verdict))
            throw Error('Invalid replay verdict.');
          // Redact and ensure callback values can be serialized before retaining this row.
          const result = redactRecord(
            { source, line: row.line, id, mode: 'replay', verdict, value },
            redaction,
          ) as (typeof results)[number];
          result.verdict = verdict;
          JSON.stringify(result);
          results.push(result);
        } catch (error) {
          results.push({
            source,
            line: row.line,
            ...(id !== undefined ? { id } : {}),
            verdict: classify(error),
            error: String(redact(serializeError(error).message, redaction)),
          });
        }
      }
      const code = exitCode(results.map((r) => r.verdict));
      if (reporter === 'json') {
        const counts = { pass: 0, fail: 0, inconclusive: 0, error: 0 };
        for (const result of results) counts[result.verdict]++;
        console.log(JSON.stringify({ results, counts, exitCode: code }));
      } else {
        for (const result of results) console.log(JSON.stringify(result));
      }
      process.exitCode = code;
      return;
    }
    const records = await loadExecutions(file);
    const outcomes: Verdict[] = [];
    const fileResults: {
      source: string;
      line: number;
      id: string;
      mode: string;
      verdict: Verdict;
      value?: unknown;
      error?: string;
    }[] = [];
    const lines =
      reporter && file.endsWith('.jsonl')
        ? (await readFile(file, 'utf8'))
            .split(/\r?\n/)
            .flatMap((line, index) => (line.trim() ? [index + 1] : []))
        : [1];
    for (const [index, raw] of records.entries()) {
      const record = safeEvidence(raw, redaction);
      if (command === 'inspect') console.log(JSON.stringify(record, null, 2));
      else {
        try {
          const value = await callback(replayExecution(record));
          const verdict = value === false ? 'fail' : (value?.verdict ?? 'pass');
          if (!['pass', 'fail', 'inconclusive', 'error'].includes(verdict))
            throw Error('Invalid replay verdict.');
          const result = redactRecord(
            { id: record.id, mode: 'replay', verdict, value },
            redaction,
          ) as (typeof fileResults)[number];
          result.verdict = verdict;
          const serialized = JSON.stringify(result);
          outcomes.push(verdict);
          if (reporter)
            fileResults.push({
              ...result,
              source: String(redact(file, redaction)),
              line: lines[index]!,
            });
          else console.log(serialized);
        } catch (error) {
          const verdict = classify(error);
          outcomes.push(verdict);
          const message = String(redact(serializeError(error).message, redaction));
          if (reporter)
            fileResults.push({
              source: String(redact(file, redaction)),
              line: lines[index]!,
              id: record.id,
              mode: 'replay',
              verdict,
              error: message,
            });
          else console.error(message);
        }
      }
    }
    if (command === 'replay') {
      const code = exitCode(outcomes);
      if (reporter) {
        const counts = { pass: 0, fail: 0, inconclusive: 0, error: 0 };
        for (const result of fileResults) counts[result.verdict]++;
        console.log(JSON.stringify({ results: fileResults, counts, exitCode: code }));
      }
      process.exitCode = code;
    }
    return;
  }
  if (command !== 'test' && command !== 'list')
    throw Error('Unknown command ' + command + '. Run circuit --help.');
  const rerun = take('--rerun');
  const includeErrors = flag('--include-errors');
  const includeInconclusive = flag('--include-inconclusive');
  const allowFallback = flag('--allow-fallback-ids');
  if ((includeErrors || includeInconclusive || allowFallback) && !rerun)
    throw Error('Rerun flags require --rerun.');
  if (rerun && command !== 'test') throw Error('--rerun requires the test command.');
  const cli: CircuitConfig = {};
  for (const [key, flag] of [
    ['trials', '--trials'],
    ['minPassRate', '--min-pass-rate'],
    ['timeout', '--timeout'],
    ['retries', '--retries'],
    ['concurrency', '--concurrency'],
    ['fileConcurrency', '--file-concurrency'],
  ] as const) {
    const value = take(flag);
    if (value !== undefined) cli[key] = Number(value);
  }
  const mode = take('--mode');
  if (mode) cli.mode = mode as Config['mode'];
  const format = take('--reporter');
  if (format) cli.reporters = format.split(',') as Config['reporters'];
  const target = take('--outputFile') ?? take('--output-file'),
    save = take('--save-baseline'),
    compare = take('--compare');
  const config = resolveConfig(project, cli);
  if (command === 'test' && config.baselineChecks && !compare)
    throw Error('baselineChecks requires --compare.');
  if (target && config.reporters.filter((v) => v !== 'terminal').length !== 1)
    throw Error('Select one machine reporter for --outputFile.');
  const coordinator =
    command === 'test' && needsBudgetCoordinator(config.runBudget) ? await startBudgetCoordinator(config.runBudget) : undefined;
  process.env.CIRCUIT_SETTINGS = JSON.stringify({
    runBudgetEndpoint: coordinator?.endpoint,
    project,
    cli,
    metadata: await provenance(),
  });
  const { filter, options } = parseCLI(['vitest', ...args]);
  const watch = !!options.watch;
  if (rerun && watch) throw Error('--rerun cannot be used with --watch.');
  options.watch = watch;
  options.run = !watch;
  options.includeTaskLocation = true;
  if (config.include.length) options.include = config.include;
  if (config.exclude.length) options.exclude = config.exclude;
  if (config.fileConcurrency !== undefined) {
    options.maxWorkers = config.fileConcurrency;
    if (config.fileConcurrency === 1) options.fileParallelism = false;
  }
  if (config.isolation === 'process') {
    options.pool = 'forks';
    options.isolate = true;
  }
  if (command === 'list') {
    const ctx = await createVitest('test', {
      ...options,
      watch: false,
      reporters: [],
    });
    try {
      const { testModules, unhandledErrors } = await ctx.collect(filter);
      const cases = testModules.flatMap((file) =>
        [...file.children.allTests()]
          .filter((t) => t.options.mode !== 'skip')
          .map((t) => ({ name: t.fullName, file: file.moduleId })),
      );
      if (!cases.length || unhandledErrors.length || testModules.some((f) => f.errors().length))
        process.exitCode = 2;
      const safeCases = cases.map(({ file, name }) => ({
        file: redact(file, redaction),
        name: redact(name, redaction),
      }));
      console.log(
        config.reporters.includes('json')
          ? JSON.stringify(safeCases)
          : safeCases.map((c) => c.file + ' > ' + c.name).join('\n'),
      );
    } finally {
      await ctx.close();
    }
    return;
  }
  let code = 2;
  let rerunInfo: { selectedIds: string[]; warnings: string[] } | undefined;
  const reporter: Reporter = {
    onTestRunStart() {
      coordinator?.reset();
    },
    async onTestRunEnd(modules, errors, reason) {
      const report = collectReport(modules, errors, redaction);
      if (coordinator) report.runBudget = coordinator.snapshot();
      if (rerunInfo) Object.assign(report, { rerun: rerunInfo });
      if (
        options.testNamePattern &&
        report.cases.every((c) => c.verdict === 'skip') &&
        !report.cases.some((c) => new RegExp(options.testNamePattern!, 'i').test(c.name))
      ) {
        report.errors.push('No tests selected.');
        report.exitCode = 2;
      }
      if (reason === 'interrupted') report.exitCode = 2;
      const comparison = compare
        ? await compareBaseline(config.directory, compare, report, config.baselineChecks)
        : undefined;
      if (comparison) applyBaselineChecks(report, comparison);
      if (save && report.exitCode !== 2) await saveBaseline(config.directory, save, report);
      for (const format of config.reporters) {
        if (format === 'terminal') {
          console.log(terminal(report));
        } else {
          const content = format === 'json' ? JSON.stringify(report, null, 2) : junit(report);
          if (target) {
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, content);
          } else console.log(content);
        }
      }
      code = report.exitCode;
      process.exitCode = code;
    },
  };
  if (rerun) {
    let ctx: Awaited<ReturnType<typeof createVitest>> | undefined;
    let allCtx: Awaited<ReturnType<typeof createVitest>> | undefined;
    let warnings: string[] = [];
    try {
      const rows = parseRerun(JSON.parse(await readFile(rerun, 'utf8')), includeErrors, includeInconclusive);
      // Collect the unfiltered universe to distinguish excluded cases from missing cases.
      allCtx = await createVitest('test', { ...options, project: undefined, testNamePattern: undefined,
        watch: false, silent: true, reporters: [] });
      const allResult = await allCtx.collect([]);
      if (allResult.unhandledErrors.length || allResult.testModules.some((m) => m.errors().length))
        throw Error('Failed to collect current tests for rerun preflight.');
      ctx = await createVitest('test', { ...options, watch: false, silent: true, reporters: [reporter] });
      const filteredResult = await ctx.collect(filter);
      if (filteredResult.unhandledErrors.length || filteredResult.testModules.some((m) => m.errors().length))
        throw Error('Failed to collect filtered tests for rerun preflight.');
      const all = allResult.testModules.flatMap((m) => [...m.children.allTests()]);
      const filtered = filteredResult.testModules.flatMap((m) => [...m.children.allTests()])
        .filter((t) => t.result().state !== 'skipped');
      const result = selectRerun(rows, all, filtered, allowFallback);
      warnings = result.warnings;
      for (const warning of result.warnings) console.error(redact('WARNING ' + warning, redaction));
      if (result.diagnostics.length) throw Error(result.diagnostics.join('\n'));
      rerunInfo = redactRecord({ selectedIds: result.selected.map((s) => s.row.id), warnings: result.warnings }, redaction) as typeof rerunInfo;
      const settings = JSON.parse(process.env.CIRCUIT_SETTINGS!);
      settings.selection = Object.fromEntries(result.selected.flatMap((s) => {
        const registration = (s.test.meta() as { circuitRegistration?: Registration }).circuitRegistration;
        return registration ? [[s.test.id, { id: stableCaseId(s.test, registration), fixtureHash: s.fixtureHash }]] : [];
      }));
      process.env.CIRCUIT_SETTINGS = JSON.stringify(settings);
      const byModule = new Map<typeof result.selected[number]['test']['module'], typeof result.selected[number]['test'][]>();
      for (const { test } of result.selected) {
        const group = byModule.get(test.module) ?? [];
        group.push(test);
        byModule.set(test.module, group);
      }
      await ctx.runTestSpecifications([...byModule].map(([module, tests]) => module.toTestSpecification(tests)));
    } catch (error) {
      const message = redact(serializeError(error).message, redaction);
      console.error(message);
      if (config.reporters.includes('json')) {
        const content = JSON.stringify(redactRecord({ version: 1, cases: [], errors: [message], exitCode: 2,
          rerun: { selectedIds: [], warnings } }, redaction), null, 2);
        if (target) { await mkdir(dirname(target), { recursive: true }); await writeFile(target, content); }
        else console.log(content);
      }
      code = 2;
    } finally {
      if (ctx) await ctx.close();
      if (allCtx) await allCtx.close();
    }
    process.exitCode = code;
    return;
  }
  const ctx = await startVitest('test', filter, {
    ...options,
    reporters: [reporter],
    silent: true,
  });
  if (!watch) {
    await coordinator?.close();
    process.exitCode = code;
    return;
  }
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await ctx.close();
    await coordinator?.close();
    process.exitCode = code;
    process.stdin.pause();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (!process.stdin.isTTY) {
    process.stdin.on('data', (chunk) => {
      if (String(chunk).trim() === 'q') void stop();
    });
  }
}
main().catch((error) => {
  console.error(redact(serializeError(error).message, redaction));
  process.exitCode = 2;
});
