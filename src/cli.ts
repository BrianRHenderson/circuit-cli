#!/usr/bin/env node
import { redactRecord } from './redaction.js';
import { manifest } from './package.js';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfigFromFile } from 'vite';
import { createVitest, parseCLI, startVitest, type Reporter } from 'vitest/node';
import { resolveConfig, defineConfig, type CircuitConfig, type Config } from './config.js';
import { loadExecutions, redact, replayExecution, safeEvidence, type Redaction } from './evidence.js';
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
import { compareTraces } from './trace-diff.js';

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
    return;
  }
  if (command === '--help' || command === 'help') {
    console.log(
      'circuit init | test [files] [-t pattern] [--watch] [--project name] [--mode mock|live] [--trials N] [--reporter terminal|json|junit] | list | inspect file | replay file --check module.mjs | diff left right',
    );
    return;
  }
  const project = await configFile();
  redaction = project.redaction ?? {};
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
      file = args.shift();
    if (!file || args.length) throw Error('Specify an execution artifact.');
    const records = await loadExecutions(file);
    const callback =
      command === 'replay' && check ? (await import(pathToFileURL(resolve(check)).href)).default : undefined;
    if (command === 'replay' && typeof callback !== 'function')
      throw Error('Replay needs --check module.mjs exporting a default assertion or evaluator function.');
    const outcomes = [];
    for (const raw of records) {
      const record = safeEvidence(raw, redaction);
      if (command === 'inspect') console.log(JSON.stringify(record, null, 2));
      else {
        try {
          const value = await callback(replayExecution(record));
          const verdict = value === false ? 'fail' : (value?.verdict ?? 'pass');
          if (!['pass', 'fail', 'inconclusive', 'error'].includes(verdict))
            throw Error('Invalid replay verdict.');
          outcomes.push(verdict);
          console.log(
            JSON.stringify(redactRecord({ id: record.id, mode: 'replay', verdict, value }, redaction)),
          );
        } catch (error) {
          outcomes.push(classify(error));
          console.error(redact(serializeError(error).message, redaction));
        }
      }
    }
    if (command === 'replay') process.exitCode = exitCode(outcomes);
    return;
  }
  if (command !== 'test' && command !== 'list')
    throw Error('Unknown command ' + command + '. Run circuit --help.');
  const cli: CircuitConfig = {};
  for (const [key, flag] of [
    ['trials', '--trials'],
    ['minPassRate', '--min-pass-rate'],
    ['timeout', '--timeout'],
    ['retries', '--retries'],
    ['concurrency', '--concurrency'],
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
  process.env.CIRCUIT_SETTINGS = JSON.stringify({
    project,
    cli,
    metadata: await provenance(),
  });
  const { filter, options } = parseCLI(['vitest', ...args]);
  const watch = !!options.watch;
  options.watch = watch;
  options.run = !watch;
  options.includeTaskLocation = true;
  if (config.include.length) options.include = config.include;
  if (config.exclude.length) options.exclude = config.exclude;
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
  const reporter: Reporter = {
    async onTestRunEnd(modules, errors, reason) {
      const report = collectReport(modules, errors, redaction);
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
  const ctx = await startVitest('test', filter, {
    ...options,
    reporters: [reporter],
    silent: true,
  });
  if (!watch) {
    process.exitCode = code;
    return;
  }
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await ctx.close();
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
