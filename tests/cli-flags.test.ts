import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  commandFlags,
  nearestFlag,
  passedToVitest,
  refuseFlags,
  refuseLookalikes,
  takeFlags,
} from '../src/cli-flags.js';
import { commandHelp, overview } from '../src/cli-help.js';
import { commands, findCommand } from '../src/commands/index.js';
import { testFlags } from '../src/commands/test-flags.js';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';
import { sourceCliArgs } from './support/source-cli.js';

const cli = (...args: string[]) =>
  spawnSync(process.execPath, sourceCliArgs(...args), { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const flagsIn = (text: string) => [...new Set(text.match(/(?<![\w-])--[a-zA-Z][\w.-]*/g) ?? [])];

describe('takeFlags', () => {
  const take = (...args: string[]) => {
    const { taken, rest } = takeFlags(args, testFlags);
    return {
      trials: taken.value('--trials'),
      output: taken.value('--outputFile'),
      verbose: taken.has('--verbose'),
      rest,
    };
  };

  test('takes values in both forms, an alias, and flags on either side of --', () => {
    expect(take('a.test.ts', '--trials=5', '-t', 'x', '--output-file', 'r.json', '--', '--verbose')).toEqual({
      trials: '5',
      output: 'r.json',
      verbose: true,
      rest: ['a.test.ts', '-t', 'x', '--'],
    });
  });

  test.each([
    [['--trials'], 'Missing value for --trials'],
    [['--trials='], 'Missing value for --trials'],
    [['--trials', '--verbose'], 'Missing value for --trials'],
    [['--trials', '1', '--trials', '2'], 'Option --trials was given twice'],
    [['--outputFile', 'a', '--output-file', 'b'], 'Option --output-file was given twice'],
    [['--verbose=true'], 'Option --verbose was given twice, or with a value it does not take.'],
  ])('refuses %j', (args, message) => {
    expect(() => take(...args)).toThrow(message);
  });
});

describe('leftover flags', () => {
  test.each([
    ['--min-pas-rate', '--min-pass-rate'],
    ['--minPassRate', '--min-pass-rate'],
    ['--timeot=100', '--timeout'],
    ['--moed', '--mode'],
    ['--mod', '--mode'],
    ['--reporters', '--reporter'],
    ['--outputfile', '--outputFile'],
  ])('%s suggests %s, also after --', (typo, suggestion) => {
    const message = 'Unknown option ' + typo.split('=')[0] + '. Did you mean ' + suggestion + '?';
    expect(() => refuseLookalikes([typo], testFlags)).toThrow(message);
    expect(() => refuseLookalikes(['--', typo], testFlags)).toThrow(message);
  });

  test('lists what goes to Vitest once, without values, short flags or anything after --', () => {
    expect(
      passedToVitest(['a.test.ts', '--project=secret', '-t', 'x', '--bail', '1', '--bail', '2', '--', '--unrelated']),
    ).toEqual(['--project', '--bail']);
  });

  test.each([
    ['--chek', 'Unknown option --chek. Did you mean --check?'],
    ['--project=secret', 'Unknown option --project. Run circuit help replay.'],
    ['-t', 'Unknown option -t. Run circuit help replay.'],
  ])('a command without Vitest refuses %s', (flag, message) => {
    expect(() => refuseFlags(['file.json', flag], findCommand('replay'))).toThrow(message);
  });
});

describe('retired commands', () => {
  let sandbox: CliSandbox;
  beforeAll(() => {
    sandbox = createCliSandbox('circuit-retired-');
    // Loading this config, or running this test, would leave a file behind.
    const leaveMark = "import { writeFileSync } from 'node:fs'; writeFileSync('mark', '');";
    writeFileSync(join(sandbox.dir, 'circuit.config.ts'), leaveMark + 'export default {};');
    writeFileSync(join(sandbox.dir, 'a.circuit.test.ts'), leaveMark);
  }, 60_000);
  afterAll(() => sandbox?.remove());

  // With flags that each command had.
  test.each([
    ['generate', ['--judge', 'private-judge', '--count', '5'], ['JSONL', '"reviewed"', '#drafting-cases-with-a-model']],
    ['review', ['--judge', 'private-judge', '--blind'], ['"expected"', '"reviewed": true', '#reviewing-cases']],
    [
      'compare',
      ['private-a.json', 'private-b.json', '--reporter', 'json'],
      [
        '--save-baseline <name>',
        'circuit test --compare <name>',
        'circuit report before.json after.json --out comparison.html',
        'ci#baselines',
        'ci#comparing-two-reports',
      ],
    ],
  ])(
    'circuit %s says what replaced it, and does nothing else',
    (name, legacy, parts) => {
      const before = readdirSync(sandbox.dir).sort();
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [sandbox.cli, ...args], { cwd: sandbox.dir, encoding: 'utf8' });
      const results = [run(name), run(name, ...legacy), run(name, '--help'), run('help', name)];
      for (const { status, stdout, stderr } of results) {
        expect(status).toBe(2);
        expect(stdout).toBe('');
        expect(stderr).toBe(results[0]!.stderr);
      }
      const { stderr } = results[0]!;
      expect(stderr).toMatch(new RegExp(`^circuit ${name} was removed in `));
      for (const part of parts) expect(stderr).toContain(part);
      expect(stderr).not.toMatch(/private|Unknown/);
      expect(readdirSync(sandbox.dir).sort()).toEqual(before);
    },
    30_000,
  );

  test('other unknown names keep the usual error', () => {
    for (const name of ['reviews', 'Compare', 'constructor'])
      expect(() => findCommand(name)).toThrow('Unknown command ' + name + '. Run circuit --help.');
  });
});

describe('help', () => {
  test('lists every command', () => {
    for (const command of commands) expect(overview(commands)).toContain('\n  ' + command.name + ' ');
  });

  test.each(commands.map((command) => [command.name, command] as const))(
    'describes the options of %s',
    (name, command) => {
      const text = commandHelp(command);
      expect(text).toContain('Usage: circuit ' + name);
      for (const flag of command.helpFlags ?? command.flags) expect(text).toContain('  ' + flag.name);
      expect(text.split('\n').filter((line) => line.length > 100)).toEqual([]);
    },
  );

  test('the reference documents every flag', () => {
    const reference = readFileSync(join(import.meta.dirname, '../docs/reference/cli.md'), 'utf8');
    const missing = commands.flatMap(commandFlags).filter((flag) => !reference.includes('`' + flag.name));
    expect(missing).toEqual([]);
  });

  test('--help works after each command and before the config loads', { timeout: 30000 }, async () => {
    // At the same time, because each one starts a process.
    const run = async (...args: string[]) => {
      try {
        return (await promisify(execFile)(process.execPath, sourceCliArgs(...args))).stdout.trim();
      } catch (error) {
        return error as { code: number; stderr: string };
      }
    };
    const [flag, named, unknown, ...own] = await Promise.all([
      run('inspect', '--help', '--circuit-config', 'missing.ts'),
      run('help', 'inspect'),
      run('help', 'inspekt'),
      ...['--help', '-h', 'help'].map((topic) => run('help', topic)),
    ]);
    expect([flag, named]).toEqual(Array(2).fill(commandHelp(findCommand('inspect'))));
    expect(own).toEqual(Array(3).fill(overview(commands)));
    expect(unknown).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Unknown command inspekt. Run circuit --help.'),
    });
  });
});

test("doesn't mistake a real Vitest flag for a typo", () => {
  const vitest = join(import.meta.dirname, '../node_modules/vitest/vitest.mjs');
  const help = spawnSync(process.execPath, [vitest, '--help', '--expand-help'], { encoding: 'utf8' }).stdout;
  const own = commandFlags(findCommand('test'));
  const ownNames: string[] = own.map((flag) => flag.name);
  const flags = flagsIn(help).filter((flag) => !ownNames.includes(flag));
  expect(flags).toEqual(expect.arrayContaining(['--project', '--retry', '--testTimeout', '--maxWorkers']));
  expect(flags.filter((flag) => nearestFlag(flag, own))).toEqual([]);
  expect(flags.filter((flag) => nearestFlag('--no-' + flag.slice(2), own))).toEqual([]);
});

test('a bad option stops the command, naming the option', { timeout: 30000 }, () => {
  const run = (...args: string[]) => {
    const result = cli('test', ...args);
    expect(result.status, args.join(' ')).toBe(2);
    return result.stderr.trim();
  };
  expect(run('--trails', '5')).toBe('Unknown option --trails. Did you mean --trials?');
  expect(run('--verbose=true')).toBe('Option --verbose was given twice, or with a value it does not take.');
  expect(run('--trials', 'abc')).toBe('Invalid --trials "abc". Invalid input: expected number, received NaN');
  expect(run('--mode', 'foo')).toBe('Invalid --mode "foo". Invalid option: expected one of "mock"|"live"');
  expect(run('--reporter', 'json,xml')).toContain('Invalid --reporter "json,xml". Invalid option');
});

test('says which flags went to Vitest', { timeout: 30000 }, () => {
  const result = cli('list', 'no-such-file', '--dir', 'tests/fixtures', '--reporter', 'json');
  expect(result.stderr).toContain('Passed to Vitest: --dir');
  expect(JSON.parse(result.stdout)).toEqual([]);
});

test('blank pass rates cannot turn a failing suite green', () => {
  for (const args of [['--min-pass-rate', '  '], ['--min-pass-rate= ']])
    expect(() => takeFlags(args, testFlags)).toThrow('Missing value');
  expect(takeFlags(['--min-pass-rate=0'], testFlags).taken.value('--min-pass-rate')).toBe('0');
});
