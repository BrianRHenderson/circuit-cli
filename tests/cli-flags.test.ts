import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { nearestFlag, passedToVitest, testFlags } from '../src/cli-flags.js';
import { sourceCliArgs } from './support/source-cli.js';

const cli = (...args: string[]) =>
  spawnSync(process.execPath, sourceCliArgs(...args), { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const flagsIn = (text: string) => [...new Set(text.match(/(?<![\w-])--[a-zA-Z][\w.-]*/g) ?? [])];

describe('passedToVitest', () => {
  test.each([
    ['--trails', '--trials'],
    ['--min-pas-rate', '--min-pass-rate'],
    ['--minPassRate', '--min-pass-rate'],
    ['--timeot=100', '--timeout'],
    ['--moed', '--mode'],
    ['--mod', '--mode'],
    ['--reporters', '--reporter'],
    ['--outputfile', '--outputFile'],
    ['--include-error', '--include-errors'],
  ])('%s suggests %s', (typo, suggestion) => {
    expect(() => passedToVitest([typo])).toThrow(
      'Unknown option ' + typo.split('=')[0] + '. Did you mean ' + suggestion + '?',
    );
  });

  test('lists other flags once, without values, short flags or anything after --', () => {
    expect(passedToVitest(['a.test.ts', '--project=secret', '-t', 'x', '--bail', '1', '--bail', '2', '--', '--unrelated'])).toEqual([
      '--project', '--bail',
    ]);
  });

  test.each([
    ['--trails', 'Unknown option --trails. Did you mean --trials?'],
    ['--trials', 'Option --trials was given twice'],
  ])('also checks %s after --', (flag, message) => {
    expect(() => passedToVitest(['--', flag, '5'])).toThrow(message);
  });

  test('a Circuit flag that is left over was repeated', () => {
    expect(() => passedToVitest(['--trials', '3'])).toThrow('Option --trials was given twice');
  });
});

test('knows every flag that circuit test --help lists', () => {
  const [own = ''] = cli('test', '--help').stdout.split('Other options pass through');
  const listed = flagsIn(own);
  expect(listed.length).toBeGreaterThan(15);
  expect(testFlags).toEqual(expect.arrayContaining(listed));
});

test("doesn't mistake a real Vitest flag for a typo", () => {
  const vitest = join(import.meta.dirname, '../node_modules/vitest/vitest.mjs');
  const help = spawnSync(process.execPath, [vitest, '--help', '--expand-help'], { encoding: 'utf8' }).stdout;
  const flags = flagsIn(help).filter((flag) => !(testFlags as readonly string[]).includes(flag));
  expect(flags).toEqual(expect.arrayContaining(['--project', '--retry', '--testTimeout', '--maxWorkers']));
  expect(flags.filter((flag) => nearestFlag(flag))).toEqual([]);
  expect(flags.filter((flag) => nearestFlag('--no-' + flag.slice(2)))).toEqual([]);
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
