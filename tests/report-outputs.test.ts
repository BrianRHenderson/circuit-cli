import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takeFlags } from '../src/cli-flags.js';
import { reportOutputs } from '../src/commands/report-outputs.js';
import { RunReporter } from '../src/commands/run-reporter.js';
import { isSameFile } from '../src/commands/same-file.js';
import { testFlags } from '../src/commands/test-flags.js';
import type { Config } from '../src/config.js';
import type { TestRunner } from '../src/runner/types.js';
import { createCliSandbox } from './support/cli-sandbox.js';

// Windows 11 24H2 with Node 22.12 to 22.16: a path reports volume 0, unless its last name is a link. For one test.
const windows = vi.hoisted(() => ({ volumeByNameIsZero: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const statSync = (path: string, options?: { bigint?: boolean }) => {
    const stat = fs.statSync(path, options) as import('node:fs').BigIntStats;
    if (windows.volumeByNameIsZero && !fs.lstatSync(path).isSymbolicLink()) stat.dev = 0n;
    return stat;
  };
  return { ...fs, statSync };
});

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
    [
      ['terminal'],
      ['--output', 'json=r', '--output', 'junit=./r'],
      'Two reports have the same --output path: "r" and "./r".',
    ],
    [['terminal'], ['--output', 'json=r', '--output', 'junit=r'], 'the same --output path: "r" and "r".'],
    [['terminal'], ['--outputFile', 'r.json'], '--outputFile needs one machine reporter'],
    [['json'], ['--outputFile', 'r.json', '--output', 'junit=r.xml'], 'Use --output for every report file'],
  ])('refuses %j with %j', (reporters, args, message) => {
    expect(() => outputs(reporters, ...args)).toThrow(message);
  });
});

/** What this folder's file system says about names that differ only in capitals. */
function ignoresCapitals(folder: string) {
  writeFileSync(join(folder, 'capitals'), '');
  return existsSync(join(folder, 'CAPITALS'));
}

describe('isSameFile', () => {
  const inFolder = (check: (folder: string) => void) => () => {
    const folder = mkdtempSync(join(tmpdir(), 'circuit-same-'));
    try {
      check(folder);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };

  test(
    'follows the file system for capitals, whether or not the files exist, and leaves nothing behind',
    inFolder((folder) => {
      const same = ignoresCapitals(folder);
      const [a, b] = [join(folder, 'new', 'r.txt'), join(folder, 'NEW', 'R.txt')];
      expect(isSameFile(a, b)).toBe(same);
      expect(isSameFile(a, join(folder, 'NEW', 'other.txt'))).toBe(false);
      expect(readdirSync(folder)).toEqual(['capitals']);
      mkdirSync(join(folder, 'new'));
      writeFileSync(a, 'kept');
      expect(isSameFile(a, b)).toBe(same);
      expect(readFileSync(a, 'utf8')).toBe('kept');
      expect(readdirSync(join(folder, 'new'))).toEqual(['r.txt']);
    }),
  );

  test(
    'knows a folder and a file by another name',
    inFolder((folder) => {
      windows.volumeByNameIsZero = true;
      onTestFinished(() => void (windows.volumeByNameIsZero = false));
      mkdirSync(join(folder, 'real'));
      // A junction needs no special rights on Windows.
      symlinkSync(join(folder, 'real'), join(folder, 'link'), 'junction');
      expect(isSameFile(join(folder, 'real', 'r'), join(folder, 'link', 'r'))).toBe(true);
      expect(isSameFile(join(folder, 'real', 'r'), join(folder, 'link', 's'))).toBe(false);
      expect(isSameFile(join(folder, 'real', 'r'), join(folder, 'r'))).toBe(false);
      writeFileSync(join(folder, 'a'), '');
      expect(isSameFile(join(folder, 'a'), join(folder, 'b'))).toBe(false);
      linkSync(join(folder, 'a'), join(folder, 'b'));
      expect(isSameFile(join(folder, 'a'), join(folder, 'b'))).toBe(true);
    }),
  );

  // Links to files need special rights on Windows.
  test.skipIf(process.platform === 'win32')(
    'follows links to a file that does not exist yet, and a `..` after a link',
    inFolder((folder) => {
      const path = (...names: string[]) => join(folder, ...names);
      mkdirSync(path('real', 'deep'), { recursive: true });
      symlinkSync(path('real', 'deep'), path('link'));
      symlinkSync(join('..', 'r'), path('real', 'deep', 'latest'));
      symlinkSync(path('link', 'latest'), path('newest'));
      expect(isSameFile(path('link', 'latest'), path('real', 'r'))).toBe(true);
      expect(isSameFile(path('newest'), path('link', 'latest'))).toBe(true);
      expect(isSameFile(path('newest'), path('r'))).toBe(false);
      // The system goes up from where a link leads to, also when another link goes that way.
      expect(isSameFile(folder + '/link/../new', path('real', 'new')), 'link/../new is real/new').toBe(true);
      expect(isSameFile(folder + '/link/../new', path('new')), 'link/../new is new').toBe(false);
      symlinkSync('link/../new', path('up'));
      expect(isSameFile(path('up'), path('real', 'new')), 'a link to link/../new').toBe(true);
      expect(isSameFile(folder + '/missing/../new', path('new')), 'missing/../new is new').toBe(true);
      symlinkSync('circle', path('circle'));
      expect(isSameFile(path('circle'), path('r'))).toBe(false);
      expect(existsSync(path('real', 'r'))).toBe(false);
    }),
  );
});

/** A folder with one passing test, and a function that runs it. */
function outputSandbox() {
  const { dir, cli, remove } = createCliSandbox('circuit-outputs-');
  writeFileSync(join(dir, 'one.test.js'), "import { test } from './dist/index.js';\ntest('works', () => {});\n");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, 'test', 'one.test.js', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
    });
  return { dir, run, remove };
}

test('one run writes every report that it can, and prints the terminal report', { timeout: 60000 }, () => {
  const { dir, run, remove } = outputSandbox();
  try {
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

test('a write diagnostic masks the path during a run and during rerun preflight', { timeout: 60000 }, () => {
  const { dir, run, remove } = outputSandbox();
  try {
    writeFileSync(join(dir, 'circuit.config.mjs'), "export default { redaction: { secrets: ['private-path'] } };");
    writeFileSync(join(dir, 'private-path'), 'blocks the directory');
    for (const args of [[], ['--rerun', 'missing.json']]) {
      const result = run(...args, '--output', 'json=private-path/report.json');
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('The json report was not written');
      expect(result.stderr).toContain('[REDACTED]');
      expect(result.stderr).not.toContain('private-path');
    }
  } finally {
    remove();
  }
});

test('two reports cannot use the same new file through a directory link', { timeout: 60000 }, () => {
  const { dir, run, remove } = outputSandbox();
  try {
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'alias'), 'junction');
    const result = run('--output', 'json=real/report', '--output', 'junit=alias/report');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('same --output path');
    expect(result.stdout).not.toContain('works');
    expect(existsSync(join(dir, 'real/report'))).toBe(false);
  } finally {
    remove();
  }
});

test('redacting words used as verdicts keeps reports readable and failures selectable', { timeout: 60000 }, () => {
  const { dir, run, remove } = outputSandbox();
  try {
    writeFileSync(
      join(dir, 'circuit.config.mjs'),
      "export default { redaction: { secrets: ['pass', 'fail', 'stable'] } };",
    );
    writeFileSync(
      join(dir, 'one.test.js'),
      `
      import { test, expect } from './dist/index.js';
      test('pass case', () => {});
      test('fail case', { fixture: 1, artifacts: 'never' }, async ({ run }) => {
        const record = await run(() => ({ verdict: 'fail' }), { input: 'pass' });
        expect(record.output).toEqual({ verdict: 'pass' });
      });
    `,
    );
    const result = run('--output', 'json=run.json', '--output', 'junit=run.xml');
    expect(result.status, result.stderr).toBe(1);
    const { cases } = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    expect(cases).toMatchObject([
      { verdict: 'pass' },
      { verdict: 'fail', name: '[REDACTED] case', idSource: 'stable' },
    ]);
    const attempt = cases[1].report.trials[0].attempts[0];
    expect(attempt).toMatchObject({
      verdict: 'fail',
      records: [{ input: '[REDACTED]', output: { verdict: '[REDACTED]' } }],
    });
    const xml = readFileSync(join(dir, 'run.xml'), 'utf8');
    expect(xml).toContain('failures="1"');
    expect(xml).toContain('<failure type="fail">');
    const html = spawnSync(process.execPath, [join(dir, 'dist/cli.js'), 'report', 'run.json', '--out', 'run.html'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(html.status, html.stderr).toBe(0);
    const again = run('--rerun', 'run.json', '--reporter', 'json');
    expect(again.status, again.stderr).toBe(1);
    expect(JSON.parse(again.stdout).rerun.selectedIds).toEqual([cases[1].id]);
  } finally {
    remove();
  }
});

test('names that differ only in capitals are two files, or an error before the run', { timeout: 60000 }, () => {
  const { dir, run, remove } = outputSandbox();
  try {
    const variants = run('--output', 'json=combined.txt', '--output', 'junit=COMBINED.txt');
    if (ignoresCapitals(dir)) {
      expect(variants.status).toBe(2);
      expect(variants.stderr).toContain('the same --output path: "combined.txt" and "COMBINED.txt".');
      expect(variants.stdout).not.toContain('works');
      expect(existsSync(join(dir, 'combined.txt'))).toBe(false);
    } else {
      expect(variants.status, variants.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, 'combined.txt'), 'utf8')).cases).toHaveLength(1);
      expect(readFileSync(join(dir, 'COMBINED.txt'), 'utf8')).toContain('<testcase');
    }
  } finally {
    remove();
  }
});

test('each run of a watch has its own start time, and a duration that a changed clock does not touch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circuit-started-'));
  const path = join(dir, 'report.json');
  const exitCode = process.exitCode;
  vi.useFakeTimers({ toFake: ['Date', 'performance'], now: new Date('2026-12-23T04:30:00Z') });
  try {
    const reporter = new RunReporter({
      outputs: [{ format: 'json', path }],
      verbose: false,
      redaction: {},
      runner: { watch: true } as TestRunner,
      baselines: { compare() {}, prepare: () => undefined, write: () => Promise.reject(Error('not used')) },
      onRerun: async () => {},
    });
    const cycle = async (clock: string) => {
      await reporter.onRunStart();
      vi.advanceTimersByTime(250);
      vi.setSystemTime(new Date(clock));
      await reporter.onRunEnd({ cases: [], errors: [] }, false);
      const { startedAt, durationMs } = JSON.parse(readFileSync(path, 'utf8'));
      return { startedAt, durationMs };
    };
    expect(await cycle('2026-12-23T03:00:00Z')).toEqual({ startedAt: '2026-12-23T04:30:00.000Z', durationMs: 250 });
    expect(await cycle('2026-12-23T03:00:00Z')).toEqual({ startedAt: '2026-12-23T03:00:00.000Z', durationMs: 250 });
  } finally {
    vi.useRealTimers();
    process.exitCode = exitCode;
    rmSync(dir, { recursive: true, force: true });
  }
});
