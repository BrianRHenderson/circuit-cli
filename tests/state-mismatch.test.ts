// What a failed toHaveState says differs. tests/assertion-mismatch.test.ts covers Vitest's own matchers.
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { assertionScope } from '../src/assertion-scope.js';
import { conversations } from '../src/conversation.js';
import {
  controlled,
  defineAdapter,
  expect as circuitExpect,
  loadExecution,
  runAgent,
  runTrials,
  saveExecution,
  type TrialEnvironment,
} from '../src/index.js';
import type { Redaction } from '../src/redaction.js';
import { redactRecord } from '../src/redaction.js';
import { loadReport, parseReport } from '../src/report-reader.js';
import { junit, terminal, type RunReport } from '../src/run-report.js';
import type { TrialOptions } from '../src/trials.js';
import { runReports, type CliReports } from './support/cli-reports.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

/** Seven blocks of a week, where `hours` can change one. */
const week = (hours: Record<number, number> = {}) => ({
  owner: 'ada',
  blocks: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day, index) => ({
    day,
    hour: hours[index] ?? 9 + index,
    room: 'Ash',
  })),
});
const recordOf = (state: Record<string, unknown>) => runAgent(() => 'ok', { input: null, state: () => state });

/** Runs `check` in trials, and returns the run as the reporters get it. */
async function runOf(
  check: (env: TrialEnvironment) => unknown,
  redaction?: Redaction,
  options: Partial<TrialOptions> = {},
) {
  const report = await runTrials(
    (env) => assertionScope.run({ findings: env.findings, redaction }, async () => void (await check(env))),
    { trials: 1, ...options },
  );
  const only = { id: 'case', idSource: 'stable', name: 'case', location: 'a.test.ts:1', verdict: report.verdict };
  const details = { ...report, testId: 'case', fixtureHash: null, configHash: 'config' };
  const run = { version: 2, exitCode: 1, errors: [], cases: [{ ...only, message: '', report: details }] };
  return redactRecord(run, redaction) as RunReport;
}
const attemptOf = (run: RunReport) => run.cases[0]!.report!.trials[0]!.attempts[0]!;
async function failed(state: unknown, expected: unknown, redaction?: Redaction) {
  const record = await recordOf({ schedule: state });
  return attemptOf(await runOf(() => circuitExpect(record).toHaveState('schedule', expected), redaction));
}
const value = (item: unknown) => ({ value: item });
const nothing = { missing: true };

test('one changed hour in seven blocks is named in the terminal, in JUnit and in the report', async () => {
  const record = await recordOf({ schedule: week({ 3: 15 }) });
  const run = await runOf(() => circuitExpect(record).toHaveState('schedule', week()));
  const mismatch = {
    matcher: 'toHaveState',
    path: ['schedule', 'blocks', 3, 'hour'],
    expected: value(12),
    actual: value(15),
  };
  expect(attemptOf(run)).toMatchObject({ verdict: 'fail', mismatch });
  expect(parseReport(run).cases[0]!.trials[0]!.attempts[0]!.mismatch).toEqual(mismatch);
  const shown = ['Property  schedule.blocks[3].hour', 'Expected  12', 'Actual    15'];
  const lines = terminal(run)
    .split('\n')
    .map((line) => line.trim());
  expect(lines.slice(lines.indexOf(shown[0]!)).slice(0, 3)).toEqual(shown);
  // The whole values stay, as before.
  expect(lines.filter((line) => line.startsWith('toHaveState state schedule expected {"owner"'))).toHaveLength(1);
  for (const line of shown) expect(junit(run)).toContain(line);
});

describe('the place follows the rules of the matcher', () => {
  test.each<[string, unknown, unknown, (string | number)[], unknown, unknown]>([
    ['a property that the test leaves out', { a: 1, b: 2 }, { b: 3 }, ['b'], value(3), value(2)],
    ['a missing property', { a: 1 }, { a: 1, b: 2 }, ['b'], value(2), nothing],
    ['null in place of a missing property', { a: null }, { a: 1 }, ['a'], value(1), value(null)],
    ['a missing entry', ['x', 'z'], ['x', 'y', 'z'], [1], value('y'), nothing],
    ['an entry too many', { list: [1, 2, 3] }, { list: [1, 3] }, ['list', 1], nothing, value(2)],
    ['an asymmetric matcher', { id: 7 }, { id: expect.any(String) }, ['id'], { text: 'Any<String>' }, value(7)],
    [
      'the one that fails among matchers that pass',
      { id: 'c1', at: 'noon' },
      { id: expect.any(String), at: expect.stringMatching(/^\d/) },
      ['at'],
      { text: 'StringMatching /^\\d/' },
      value('noon'),
    ],
    ['the whole value', 'open', 'closed', [], value('closed'), value('open')],
    ['another kind of value', { a: [1] }, { a: { b: 1 } }, ['a'], value({ b: 1 }), value([1])],
  ])('%s', async (_, state, expected, path, want, have) => {
    expect((await failed(state, expected)).mismatch).toEqual({
      matcher: 'toHaveState',
      path: ['schedule', ...path],
      expected: want,
      actual: have,
    });
  });

  test('a conversation shows its latest turn', async () => {
    let turn = 0;
    const agent = defineAdapter<string, string>({
      name: 'chat',
      capabilities: { ...controlled, conversation: true },
      execute: (input) => input,
    });
    const chat = conversations((target, options) => runAgent(target, options))(agent, {
      state: () => ({ row: { n: ++turn } }),
    });
    await chat.send('a');
    await chat.send('b');
    const { mismatch } = attemptOf(await runOf(() => circuitExpect(chat).toHaveState('row', { n: 1 })));
    expect(mismatch).toMatchObject({ path: ['row', 'n'], expected: value(1), actual: value(2) });
  });
});

describe('no place is better than a wrong one', () => {
  test('a negated check, a wrong name and an expected value that is no evidence keep their message', async () => {
    const record = await recordOf({ row: { n: 1 } });
    const checks: [() => unknown, RegExp][] = [
      [() => circuitExpect(record).not.toHaveState('row', { n: 1 }), /^Expected not state row Expected \{"n":1\}/],
      [() => circuitExpect(record).toHaveState('rows', { n: 1 }), /^No state named "rows"/],
      [() => circuitExpect(record).toHaveState('row', { n: undefined }), /\$\.expected\.n/],
    ];
    for (const [check, message] of checks) {
      const attempt = attemptOf(await runOf(check));
      expect(attempt.error).toMatch(message);
      expect(attempt).not.toHaveProperty('mismatch');
    }
  });

  test('a redacted record stays inconclusive', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'circuit-state-'));
    try {
      await saveExecution(await recordOf({ row: { pin: 1, n: 1 } }), join(folder, 'a.json'), { keys: ['pin'] });
      const loaded = await loadExecution(join(folder, 'a.json'));
      const attempt = attemptOf(await runOf(() => circuitExpect(loaded).toHaveState('row', { n: 2 })));
      expect(attempt.verdict).toBe('inconclusive');
      expect(attempt).not.toHaveProperty('mismatch');
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  test('a matcher that changes its mind leaves the message alone', async () => {
    let asked = 0;
    const fickle = { asymmetricMatch: () => asked++ > 0, toString: () => 'Fickle' };
    const attempt = await failed({ a: 1 }, { a: fickle });
    expect(attempt.verdict).toBe('fail');
    expect(attempt.error).toMatch(/^Expected state schedule Expected /);
    expect(attempt).not.toHaveProperty('mismatch');
  });
});

describe('redaction', () => {
  test('hides a value and everything below a masked name', async () => {
    const state = { login: { pin: 'state-1111', user: 'ada' }, note: 'state-2222' };
    const byKey = await failed(state, { login: { pin: 'test-3333' } }, { keys: ['pin'] });
    expect(byKey.mismatch).toMatchObject({
      path: ['schedule', 'login', 'pin'],
      expected: value('[REDACTED]'),
      actual: value('[REDACTED]'),
    });
    const byParent = await failed(state, { login: { pin: 'test-3333' } }, { keys: ['login'] });
    expect(byParent.mismatch!.path).toEqual(['schedule', 'login']);
    const bySecret = await failed(state, { note: 'other' }, { secrets: ['state-2222'] });
    expect(bySecret.mismatch).toMatchObject({ path: ['schedule', 'note'], actual: value('[REDACTED]') });
    expect(JSON.stringify([byKey, byParent])).not.toMatch(/1111|3333/);
    expect(JSON.stringify(bySecret)).not.toContain('2222');
  });
});

test('trials with the same wrong state are still shown once, also when the difference is long', async () => {
  const long = 'x'.repeat(600);
  const record = await recordOf({ row: { text: long + 'a' } });
  const run = await runOf(() => circuitExpect(record).toHaveState('row', { text: long + 'b' }), undefined, {
    trials: 3,
  });
  expect(attemptOf(run).mismatch).toMatchObject({ actual: { cut: true } });
  expect(terminal(run)).toContain('Trials 1, 2, 3 fail');
  const other = await recordOf({ row: { text: long + 'c' } });
  const mixed = await runOf(({ trial }) => circuitExpect(trial === 2 ? other : record).toHaveState('row', { text: 'b' }), undefined, { trials: 3 }); // prettier-ignore
  expect(terminal(mixed)).toMatch(/Trials 1, 3 fail[\s\S]*Trial 2 fail/);
});

test('outside a trial nothing is looked for', async () => {
  const record = await recordOf({ row: { n: 1 } });
  let asked = 0;
  const counting = { asymmetricMatch: () => (asked++, false), toString: () => 'Counting' };
  expect(() => circuitExpect(record).toHaveState('row', { n: counting })).toThrow('Expected state row');
  expect(asked).toBe(1);
});

// A rule for keys also finds the fields of the report itself. `expect(…).toEqual` has the same difference.
describe('the command, when the redaction masks a part of the difference', () => {
  const secret = 'sentinel-6021';
  const keys = ['', 'path', 'mismatch', 'expected', 'actual'];
  let sandbox: CliSandbox;
  let runs: { key: string; verbose: boolean; output: CliReports }[];
  beforeAll(async () => {
    sandbox = createCliSandbox('circuit-masked-');
    for (const key of keys) {
      const folder = join(sandbox.dir, 'key' + key);
      mkdirSync(folder);
      const redaction = { keys: key ? [key] : [], secrets: [secret] };
      writeFileSync(join(folder, 'circuit.config.ts'), `export default ${JSON.stringify({ redaction })};`);
      writeFileSync(
        join(folder, 'state.circuit.test.ts'),
        `import { test, expect } from 'circuit-cli';
test('state', { trials: 2 }, async ({ run }) => {
  const state = () => ({ week: { owner: '${secret}', hour: 15 } });
  expect(await run(() => 'ok', { input: null, state })).toHaveState('week', { hour: 12 });
});
test('value', () => { expect({ hour: 15 }).toEqual({ hour: 12 }); });
`,
      );
    }
    runs = await Promise.all(
      keys
        .flatMap((key) => [false, true].map((verbose) => ({ key, verbose })))
        .map(async ({ key, verbose }) => ({
          key,
          verbose,
          output: await runReports(sandbox, 'state', { folder: 'key' + key, flags: verbose ? ['--verbose'] : [] }),
        })),
    );
  }, 60_000);
  afterAll(() => sandbox?.remove());

  test.each(keys.flatMap((key) => [false, true].map((verbose) => [key || 'nothing', verbose, key] as const)))(
    'with %s masked and --verbose %s, the assertion is still what failed',
    async (_, verbose, key) => {
      const { output } = runs.find((run) => run.key === key && run.verbose === verbose)!;
      expect(output.code).toBe(1);
      expect(output.text).not.toMatch(/Unhandled|TypeError/);
      const saved = await loadReport(output.path);
      expect(saved.cases.map(({ name, verdict, counts }) => [name, verdict, counts.failed])).toEqual([
        ['state', 'fail', 2],
        ['value', 'fail', 1],
      ]);
      const [state] = saved.cases[0]!.trials[0]!.attempts;
      expect(state!.error).toMatch(/^Expected state week Expected /);
      for (const text of [output.text, output.xml]) {
        expect(text).toContain('toHaveState state week expected');
        // The place is there with both values or not at all.
        for (const line of ['Property  week.hour', 'Expected  12', 'Actual    15'])
          expect(text.includes(line)).toBe(!key);
      }
      expect(state!.mismatch).toEqual(
        key
          ? undefined
          : { matcher: 'toHaveState', path: ['week', 'hour'], expected: { value: 12 }, actual: { value: 15 } },
      );
      for (const text of [output.text, output.xml, output.json, JSON.stringify(saved)])
        expect(text).not.toContain(secret);
    },
  );
});
