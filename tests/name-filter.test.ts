// What a run with -t prints about the tests that it left out, and the way from a failure to its rerun.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { commandHelp } from '../src/cli-help.js';
import { testCommand } from '../src/commands/test.js';
import type { RunReport } from '../src/run-report.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
const write = (name: string, text: string) => writeFileSync(join(sandbox.dir, name), text);
beforeAll(() => {
  sandbox = createCliSandbox('circuit-filter-');
  write('circuit.config.ts', "export default { include: ['*.case.js'], redaction: { secrets: ['hush'] } };");
  const unreviewed = {
    id: 'draft',
    criterion: 'Polite',
    input: 'Hi',
    output: 'Hello',
    expected: 'pass',
    reviewed: false,
  };
  write('cases.jsonl', JSON.stringify(unreviewed) + '\n');
  write(
    'many.case.js',
    `import { describe, test as plain } from 'vitest';
     import { defineJudge, test } from './dist/index.js';
     for (let i = 1; i <= 39; i++) test('case ' + i, () => {});
     describe('refunds', () => { test('once', () => {}); test('twice', () => {}); });
     test.skip('left out by hand', () => {});
     describe.skip('paused', () => { describe('inner', () => { test('in a paused suite', () => {}); }); });
     describe.todo('later', () => { test('in a planned suite', () => {}); });
     plain('a plain Vitest test', () => {});
     const evaluator = { evaluate: () => { throw Error('not asked'); } };
     test.judge(defineJudge({ name: 'tone', instructions: 'Be fair.', evaluator }), { cases: 'cases.jsonl', allowUnreviewed: true });`,
  );
  write('secret.case.js', `import { test } from './dist/index.js'; test.skip('keeps hush', () => {});`);
  write(
    'orders.case.js',
    `import { existsSync } from 'node:fs';
     import { expect, test } from './dist/index.js';
     test('refunds once', () => { expect(existsSync('fixed')).toBe(true); });
     test('refunds twice', () => {});
     test('ships', () => { expect(existsSync('fixed')).toBe(true); });`,
  );
}, 60_000);
afterAll(() => sandbox?.remove());

const run = (...args: string[]) => {
  const { status, stdout } = spawnSync(process.execPath, [sandbox.cli, 'test', ...args], {
    cwd: sandbox.dir,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { status, stdout, lines: stdout.split(/\r?\n/).filter((line) => /^(PASS|FAIL|ERROR|SKIP) /.test(line)) };
};
const summary = 'SKIP 39 tests that -t left out. --verbose lists them.';
/** Skipped for another reason, or for one that can't be told. */
const visible = [
  'SKIP left out by hand',
  'SKIP paused > inner > in a paused suite',
  'SKIP later > in a planned suite',
  'SKIP a plain Vitest test',
  'SKIP judge tone > draft (unreviewed)',
];
const names = (lines: string[]) => lines.map((line) => line.replace(/ \([^()]*\.case\.js[^()]*\).*$/, ''));

test('two of 41 tests: the other 39 are one line, and real skips keep theirs', { timeout: 60_000 }, () => {
  const { status, lines } = run('many.case.js', '-t', 'refunds');
  expect(status).toBe(0);
  expect(names(lines).sort()).toEqual(['PASS refunds > once', 'PASS refunds > twice', summary, ...visible].sort());
  expect(lines.at(-1)).toBe(summary);
});

test('verbose text and machine reports still have every test', { timeout: 60_000 }, () => {
  const reports = ['--output', 'json=many.json', '--output', 'junit=many.xml', '--reporter', 'terminal'];
  const { status, lines } = run('many.case.js', '-t', 'refunds', '--verbose', ...reports);
  expect(status).toBe(0);
  expect(lines).toHaveLength(46);
  expect(lines).not.toContain(summary);
  const report = JSON.parse(readFileSync(join(sandbox.dir, 'many.json'), 'utf8')) as RunReport;
  expect(report.cases.map(({ verdict }) => verdict).filter((verdict) => verdict === 'skip')).toHaveLength(44);
  const fields = new Set(report.cases.flatMap((item) => Object.keys(item)));
  expect([...fields].sort()).toEqual([
    'durationMs',
    'id',
    'idSource',
    'location',
    'message',
    'name',
    'report',
    'verdict',
  ]);
  expect(readFileSync(join(sandbox.dir, 'many.xml'), 'utf8').match(/<testcase /g)).toHaveLength(46);
});

test('a pattern that matches nothing, other capitals too, is still an error', { timeout: 60_000 }, () => {
  for (const pattern of ['nothing', 'REFUNDS']) {
    const { status, lines } = run('many.case.js', '-t', pattern);
    expect(status).toBe(2);
    expect(lines[0]).toBe('ERROR No tests selected.');
    expect(lines.at(-1)).toBe(summary.replace('39', '41'));
  }
  // Without a filter, nothing was left out.
  expect(run('many.case.js').lines.join('\n')).not.toContain('left out.');
});

test('the name is compared before redaction', { timeout: 60_000 }, () => {
  const { status, lines } = run('secret.case.js', '-t', 'hush');
  expect(status).toBe(2);
  expect(names(lines)).toEqual(['ERROR All selected tests were skipped.', 'SKIP keeps [REDACTED]']);
});

test('the examples in the help run the failures again', { timeout: 60_000 }, () => {
  const examples = Array.from(commandHelp(testCommand).matchAll(/^ {2}npx circuit test (.+)$/gm), (match) =>
    match[1]!.match(/"[^"]*"|\S+/g)!.map((word) => word.replaceAll('"', '')),
  );
  expect(examples).toEqual([
    ['-t', 'refunds', '--output', 'json=failures.json'],
    ['--rerun', 'failures.json'],
  ]);
  const [first, again] = examples as [string[], string[]];
  const failed = run('orders.case.js', ...first);
  expect([failed.status, names(failed.lines)]).toEqual([
    1,
    ['FAIL refunds once', 'PASS refunds twice', 'SKIP 1 test that -t left out. --verbose lists it.'],
  ]);
  write('fixed', '');
  const fixed = run(...again);
  expect(fixed.status).toBe(0);
  expect(names(fixed.lines).filter((line) => !line.startsWith('SKIP'))).toEqual(['PASS refunds once']);
});
