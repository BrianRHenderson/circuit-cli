import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { takeFlags } from '../src/cli-flags.js';
import { reportOutputs } from '../src/commands/report-outputs.js';
import { testFlags } from '../src/commands/test-flags.js';
import type { Config } from '../src/config.js';
import { createCliSandbox } from './support/cli-sandbox.js';

const outputs = (reporters: Config['reporters'], ...args: string[]) =>
  reportOutputs(reporters, takeFlags(args, testFlags).taken);

describe('reportOutputs', () => {
  test('adds each file to what goes to stdout', () => {
    expect(outputs(['terminal'], '--output', 'json=a=b.json', '--output=junit=r.xml')).toEqual([
      { format: 'terminal' },
      { format: 'json', path: 'a=b.json' },
      { format: 'junit', path: 'r.xml' },
    ]);
  });

  test('a reporter with a file is not printed too', () => {
    expect(outputs(['terminal', 'json'], '--output', 'json=r.json')).toEqual([
      { format: 'terminal' },
      { format: 'json', path: 'r.json' },
    ]);
    expect(outputs(['terminal', 'junit'], '--outputFile', 'r.xml')).toEqual([
      { format: 'terminal' },
      { format: 'junit', path: 'r.xml' },
    ]);
    expect(outputs(['json'])).toEqual([{ format: 'json' }]);
  });

  test.each<[Config['reporters'], string[], string]>([
    [['terminal', 'json'], [], 'terminal and json would mix on stdout. Add --output json=<path>.'],
    [['terminal', 'json', 'junit'], [], 'Add --output json=<path> --output junit=<path>.'],
    [['json', 'junit'], [], 'json and junit would mix on stdout. Add --output junit=<path>.'],
    [['terminal'], ['--output', 'r.json'], 'Invalid --output "r.json". Use json=<path> or junit=<path>.'],
    [['terminal'], ['--output', 'json='], 'Invalid --output "json=".'],
    [['terminal'], ['--output', 'terminal=r.txt'], 'Invalid --output "terminal=r.txt".'],
    [['terminal'], ['--output', 'json=r', '--output', 'junit=./r'], 'Two reports have the same --output path.'],
    [['terminal'], ['--outputFile', 'r.json'], '--outputFile needs one machine reporter'],
    [['json'], ['--outputFile', 'r.json', '--output', 'junit=r.xml'], 'Use --output for every report file'],
  ])('refuses %j with %j', (reporters, args, message) => {
    expect(() => outputs(reporters, ...args)).toThrow(message);
  });
});

test('one run writes every report that it can, and prints the terminal report', { timeout: 60000 }, () => {
  const { dir, cli, remove } = createCliSandbox('circuit-outputs-');
  try {
    writeFileSync(join(dir, 'one.test.js'), "import { test } from './dist/index.js';\ntest('works', () => {});\n");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, 'test', 'one.test.js', ...args], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1' },
      });
    const result = run('--output', 'json=out/r.json', '--output', 'junit=out/r.xml');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('works');
    expect(JSON.parse(readFileSync(join(dir, 'out/r.json'), 'utf8')).cases).toHaveLength(1);
    expect(readFileSync(join(dir, 'out/r.xml'), 'utf8')).toContain('<testcase');
    // `out` is a folder, so that file can't be written. The other one and the baseline still are.
    const partly = run('--output', 'junit=out', '--output', 'json=second.json', '--save-baseline', 'base');
    expect(partly.status).toBe(2);
    expect(partly.stderr).toContain('The junit report was not written: ');
    expect(partly.stderr).toContain('base');
    expect(JSON.parse(readFileSync(join(dir, 'second.json'), 'utf8')).exitCode).toBe(0);
    expect(readdirSync(join(dir, '.circuit/baselines'))).toHaveLength(1);
  } finally {
    remove();
  }
});
