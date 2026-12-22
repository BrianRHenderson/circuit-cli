import { z } from 'zod';
import type { Flag } from '../cli-flags.js';
import { defineConfig, type CircuitConfig, type Config } from '../config.js';
import type { CommandInput } from './types.js';

interface SettingFlag extends Flag {
  /** The config that the flag's text stands for. It is checked afterwards, like a config file. */
  setting(text: string): CircuitConfig;
}

/** Flags that replace a setting of the config file. */
const settingFlags = [
  {
    name: '--mode',
    value: 'mock|live',
    help: 'Run mode for every test',
    setting: (text) => ({ mode: text as Config['mode'] }),
  },
  {
    name: '--trials',
    value: '<n>',
    help: 'Trials per test (overrides test options)',
    setting: (text) => ({ trials: Number(text) }),
  },
  {
    name: '--min-pass-rate',
    value: '<0-1>',
    help: 'Pass rate a test needs',
    setting: (text) => ({ minPassRate: Number(text) }),
  },
  {
    name: '--concurrency',
    value: '<n>',
    help: 'Trials of one test running at once',
    setting: (text) => ({ concurrency: Number(text) }),
  },
  {
    name: '--file-concurrency',
    value: '<n>',
    help: 'Test files running at once (use 1 for one local model)',
    setting: (text) => ({ fileConcurrency: Number(text) }),
  },
  {
    name: '--timeout',
    value: '<ms>',
    help: 'Per-execution timeout',
    setting: (text) => ({ timeout: Number(text) }),
  },
  {
    name: '--retries',
    value: '<n>',
    help: 'Extra attempts for infrastructure errors',
    setting: (text) => ({ retries: Number(text) }),
  },
  {
    name: '--reporter',
    value: '<list>',
    help: 'terminal, json, junit (comma-separated)',
    setting: (text) => ({ reporters: text.split(',') as Config['reporters'] }),
  },
] as const satisfies readonly SettingFlag[];

export const testFlags = [
  ...settingFlags,
  {
    name: '--output',
    value: '<format=path>',
    repeat: true,
    help: 'Write a json or junit report to a file. Repeatable',
  },
  {
    name: '--outputFile',
    alias: '--output-file',
    value: '<path>',
    help: 'Write the one machine report in --reporter to a file',
  },
  { name: '--save-baseline', value: '<name>', help: 'Save results as a baseline' },
  { name: '--update-baseline', help: 'With --save-baseline, replace it if it exists' },
  { name: '--compare', value: '<name>', help: 'Compare with a saved baseline' },
  { name: '--rerun', value: '<report.json>', help: 'Rerun failed cases from a JSON report' },
  { name: '--include-errors', help: 'With --rerun, also cases that ended in an error' },
  { name: '--include-inconclusive', help: 'With --rerun, also inconclusive cases' },
  { name: '--allow-fallback-ids', help: 'With --rerun, match cases that have no stable ID' },
  { name: '--verbose', help: "Print every count and passing trials' evidence" },
] as const satisfies readonly Flag[];

/** What `circuit test` and `circuit list` get. */
export type TestInput = CommandInput<(typeof testFlags)[number]['name']>;

/** Checks one setting at a time, so the error names the flag and its value. */
function readSetting(flag: SettingFlag, text: string): CircuitConfig {
  try {
    return defineConfig(flag.setting(text));
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const problems = error.issues.map((issue) => issue.message).join('. ');
    throw Error('Invalid ' + flag.name + ' ' + JSON.stringify(text) + '. ' + problems, { cause: error });
  }
}

/** The settings that were given as flags. */
export function cliSettings(flags: TestInput['flags']): CircuitConfig {
  const settings: CircuitConfig = {};
  for (const flag of settingFlags) {
    const text = flags.value(flag.name);
    if (text !== undefined) Object.assign(settings, readSetting(flag, text));
  }
  return settings;
}

export const passedOptions = (
  command: string,
) => `Other options pass through to Vitest, for example -t <pattern>, --watch, --project <name>
and --no-file-parallelism. Run circuit ${command} --help --vitest to list them. An option that looks
like a mistyped Circuit option stops the run.`;

export async function vitestHelp() {
  const { printVitestHelp } = await import('../runner/vitest.js');
  printVitestHelp();
}
