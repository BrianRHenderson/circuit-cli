// The first difference that made an assertion fail: where it is, both values, and how trials share it.
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { assertionScope } from '../src/assertion-scope.js';
import { expect as circuitExpect, functionAdapter, InfrastructureError, runAgent, runTrials } from '../src/index.js';
import { redactRecord, type Redaction } from '../src/redaction.js';
import { loadReport, pairReports, parseReport } from '../src/report.js';
import { terminal, type RunReport } from '../src/run-report.js';
import { renderReport } from '../src/viewer.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

/** Real assertion failures, through the trials that keep them. */
async function runChecks(checks: (() => void)[], redaction?: Redaction, options = {}) {
  return runTrials(
    ({ findings, trial }) => assertionScope.run({ findings, redaction }, async () => checks[trial - 1]!()),
    { trials: checks.length, ...options },
  );
}
/** What the report has about one failed assertion. */
async function mismatchOf(check: () => void, redaction?: Redaction): Promise<any> {
  const { trials, verdict } = await runChecks([check], redaction);
  expect(verdict).toBe('fail');
  // The final outcome and its attempt say the same.
  expect((trials[0] as any).mismatch).toEqual((trials[0]!.attempts[0] as any).mismatch);
  return (trials[0] as any).mismatch;
}
const value = (item: unknown) => ({ value: item });
const text = (item: string) => ({ text: item });
const missing = { missing: true };
const same = Object.fromEntries(Array.from({ length: 200 }, (_, index) => ['field' + index, index]));
const circular: any = { name: 'a' };
circular.self = circular;

type Row = [name: string, check: () => void, path: (string | number)[], expected: unknown, actual: unknown];
const rows: Row[] = [
  [
    'a nested property next to one that is the same',
    () =>
      circuitExpect({ status: 'available', room: { name: 'x', seats: 7 }, minutes: 60 }).toMatchObject({
        status: 'available',
        room: { name: 'y' },
      }),
    ['room', 'name'],
    value('y'),
    value('x'),
  ],
  [
    'one of many properties',
    () => circuitExpect({ ...same, field150: 'wrong' }).toEqual(same),
    ['field150'],
    value(150),
    value('wrong'),
  ],
  [
    'an entry of a nested array',
    () => circuitExpect({ rooms: [{ seats: [1, 2] }, { seats: [3, 5] }] }).toEqual({ rooms: [{ seats: [1, 2] }, { seats: [3, 4] }] }), // prettier-ignore
    ['rooms', 1, 'seats', 1],
    value(4),
    value(5),
  ],
  ['a missing property', () => circuitExpect({ a: 1 }).toEqual({ a: 1, b: 2 }), ['b'], value(2), missing],
  ['a missing property of a partial match', () => circuitExpect({ a: 1 }).toMatchObject({ b: undefined }), ['b'], text('undefined'), missing], // prettier-ignore
  ['an undefined property', () => circuitExpect({ a: undefined }).toEqual({ a: null }), ['a'], value(null), text('undefined')], // prettier-ignore
  ['an undefined property that only a strict match refuses', () => circuitExpect({ a: undefined }).toStrictEqual({}), ['a'], missing, text('undefined')], // prettier-ignore
  ['a property too many', () => circuitExpect({ a: 1, b: { c: 2 } }).toEqual({ a: 1 }), ['b'], missing, value({ c: 2 })], // prettier-ignore
  ['an entry too many, first', () => circuitExpect(['x', 'y', 'z']).toEqual(['y', 'z']), [0], missing, value('x')],
  ['an entry too many, between', () => circuitExpect(['x', 'y', 'z']).toEqual(['x', 'z']), [1], missing, value('y')],
  ['an entry too many, last', () => circuitExpect(['x', 'y', 'z']).toEqual(['x', 'y']), [2], missing, value('z')],
  ['a missing entry', () => circuitExpect(['x', 'z']).toEqual(['x', 'y', 'z']), [1], value('y'), missing],
  ['other entries, and more of them', () => circuitExpect([{ n: 1 }, { n: 2 }]).toEqual([{ n: 3 }]), [0, 'n'], value(3), value(1)], // prettier-ignore
  [
    'an entry too many in a partial match, whose other entries have more properties',
    () =>
      circuitExpect({ skipped: [{ name: 'x', reason: 'busy' }, { name: 'y', reason: 'busy' }] }).toMatchObject({ skipped: [{ name: 'x' }] }), // prettier-ignore
    ['skipped', 1],
    missing,
    value({ name: 'y', reason: 'busy' }),
  ],
  ['null', () => circuitExpect({ a: 'x' }).toEqual({ a: null }), ['a'], value(null), value('x')],
  ['false', () => circuitExpect({ a: true }).toEqual({ a: false }), ['a'], value(false), value(true)],
  ['zero', () => circuitExpect({ a: 5 }).toEqual({ a: 0 }), ['a'], value(0), value(5)],
  ['an empty string', () => circuitExpect({ a: '' }).toEqual({ a: 'x' }), ['a'], value('x'), value('')],
  ['a number as text', () => circuitExpect({ a: '3' }).toEqual({ a: 3 }), ['a'], value(3), value('3')],
  ['a number that JSON has no value for', () => circuitExpect({ a: NaN }).toEqual({ a: 1 }), ['a'], value(1), text('NaN')], // prettier-ignore
  ['an object in place of text', () => circuitExpect({ a: { b: 1 } }).toEqual({ a: 'x' }), ['a'], value('x'), value({ b: 1 })], // prettier-ignore
  [
    'the one that matters, after others that a partial match allows',
    () => circuitExpect({ z: 9, a: 1, b: 1, c: 1 }).toMatchObject({ a: 1, b: 2 }),
    ['b'],
    value(2),
    value(1),
  ],
  [
    'the first of several, in the order of the expected value',
    () => circuitExpect({ a: 1, b: 1, c: 1 }).toEqual({ c: 2, b: 2, a: 1 }),
    ['c'],
    value(2),
    value(1),
  ],
  [
    'one next to a matcher that passes',
    () => circuitExpect({ at: 'now', n: 3 }).toEqual({ at: circuitExpect.any(String), n: 2 }),
    ['n'],
    value(2),
    value(3),
  ],
  ['a matcher that fails', () => circuitExpect({ at: 5 }).toEqual({ at: circuitExpect.any(String) }), ['at'], text('Any<String>'), value(5)], // prettier-ignore
  [
    'names that need quotes',
    () => circuitExpect({ 'a.b': { 'c d': [1] } }).toEqual({ 'a.b': { 'c d': [2] } }),
    ['a.b', 'c d', 0],
    value(2),
    value(1),
  ],
  ['toHaveProperty', () => circuitExpect({ a: { b: 1 } }).toHaveProperty('a.b', 2), ['a', 'b'], value(2), value(1)],
  ['toHaveLength', () => circuitExpect(['x', 'y']).toHaveLength(1), ['length'], value(1), value(2)],
  ['toBe', () => circuitExpect('x').toBe('y'), [], value('y'), value('x')],
  ['a value that contains itself', () => circuitExpect(circular).toMatchObject({ name: 'b' }), ['name'], value('b'), value('a')], // prettier-ignore
  [
    'an entry that contains itself',
    () => circuitExpect({ list: [circular] }).toEqual({ list: [] }),
    ['list', 0],
    missing,
    value({ name: 'a', self: '[Circular]' }),
  ],
];

describe('the first difference', () => {
  test.each(rows)('is %s', async (_, check, path, expected, actual) => {
    expect(await mismatchOf(check)).toEqual({ matcher: expect.stringMatching(/^to/), path, expected, actual });
  });

  test('names the matcher and respects an equality tester of the project', async () => {
    const cents = (a: any, b: any) =>
      a?.cents !== undefined && b?.cents !== undefined
        ? Math.abs(a.cents - b.cents) < 2 && a.unit === b.unit
        : undefined;
    circuitExpect.addEqualityTesters([cents]);
    const mismatch = await mismatchOf(() =>
      circuitExpect({ price: { cents: 1 }, name: 'x' }).toEqual({ price: { cents: 2 }, name: 'y' }),
    );
    // The prices differ, and the tester says that it doesn't matter.
    expect(mismatch).toMatchObject({ matcher: 'toEqual', path: ['name'] });
    // Also where the numbers alone are no price, and only the matcher refuses them.
    const unit = await mismatchOf(() =>
      circuitExpect({ price: { cents: 1, unit: 'x' } }).toEqual({ price: { cents: 2, unit: 'y' } }),
    );
    expect(unit).toMatchObject({ path: ['price', 'unit'], expected: value('y'), actual: value('x') });
    // The same for a list in which one entry may be anything.
    const isAny = (a: any, b: any) =>
      Array.isArray(a) && b?.[0] === 'any' ? isDeepStrictEqual(a.slice(1), b.slice(1)) : undefined;
    circuitExpect.addEqualityTesters([isAny]);
    const entry = await mismatchOf(() => circuitExpect(['x', 1, 2]).toEqual(['any', 1, 3]));
    expect(entry).toMatchObject({ path: [2], expected: value(3), actual: value(2) });
  });

  test('is found at the end of large values, which are cut', async () => {
    const list = Array.from({ length: 5000 }, (_, index) => ({ id: index, note: 'n'.repeat(50) }));
    const long = 'z'.repeat(5000);
    const actual = structuredClone(list);
    actual[4999]!.note = long + 'actual';
    list[4999]!.note = long + 'expected';
    const mismatch = await mismatchOf(() => circuitExpect({ list: actual }).toEqual({ list }));
    expect(mismatch.path).toEqual(['list', 4999, 'note']);
    // Both ends are visible, although 5000 characters before them are the same.
    expect(mismatch.expected).toEqual({ text: expect.stringMatching(/^"….*expected"$/), cut: true });
    expect(mismatch.actual).toEqual({ text: expect.stringMatching(/^"….*actual"$/), cut: true });
    expect(JSON.stringify(mismatch).length).toBeLessThan(1200);
  });

  test.each<[string, () => void]>([
    ['toContainEqual', () => circuitExpect([{ a: 1 }]).toContainEqual({ a: 2 })],
    ['not.toEqual', () => circuitExpect({ a: 1 }).not.toEqual({ a: 1 })],
    ['toSatisfy', () => circuitExpect(1).toSatisfy((n: number) => n > 1)],
    ['toBe with two objects', () => circuitExpect({ a: 1 }).toBe({ a: 1 })],
    // Both sides would read the same.
    ['two maps', () => circuitExpect({ m: new Map([['a', 1]]) }).toEqual({ m: new Map([['a', 2]]) })],
    ['an object of another class', () => circuitExpect(new (class A { x = 1; })()).toStrictEqual({ x: 1 })], // prettier-ignore
  ])('is not made up for %s', async (_, check) => {
    const { trials } = await runChecks([check]);
    expect(trials[0]).toMatchObject({ verdict: 'fail', error: expect.stringMatching(/^expected/) });
    expect(trials[0]).not.toHaveProperty('mismatch');
  });

  test('leaves the failure as it is when it cannot be read', async () => {
    let reads = 0;
    let allowed = Infinity;
    const actual = {
      get name() {
        if (++reads > allowed) throw Error('unreadable');
        return 'x';
      },
    };
    const check = () => circuitExpect(actual).toEqual({ name: 'y' });
    // As often as the matcher itself needs it, and not once more.
    expect(check).toThrow('to deeply equal');
    allowed = 2 * reads;
    const { trials } = await runChecks([check]);
    expect(reads).toBeGreaterThan(allowed);
    expect(trials[0]).toMatchObject({ verdict: 'fail', error: expect.stringContaining('to deeply equal') });
    expect(trials[0]).not.toHaveProperty('mismatch');
  });
});

/** Runs a check that fails, and then changes what it compared. */
const thenChange = (check: () => void, change: () => void) => () => {
  try {
    check();
  } finally {
    change();
  }
};
describe('values that change after the assertion', () => {
  const available = (name: string): any => ({ status: 'available', room: { name } });

  test.each([
    ['another value', 'Cedar'],
    ['the expected one', 'Ash'],
  ])('are shown as they were when the actual one becomes %s', async (_, later) => {
    const result = available('Suite 4');
    const report = await runChecks([
      thenChange(
        () => circuitExpect(result).toMatchObject(available('Ash')),
        () => (result.room.name = later),
      ),
    ]);
    expect(result.room.name).toBe(later);
    const mismatch = {
      matcher: 'toMatchObject',
      path: ['room', 'name'],
      expected: value('Ash'),
      actual: value('Suite 4'),
    };
    expect(report.trials[0]).toMatchObject({ verdict: 'fail', mismatch });
    // The same for people, and in a file.
    expect(terminal(asCase(report))).toMatch(/Property\s+room\.name\n\s+Expected\s+"Ash"\n\s+Actual\s+"Suite 4"/);
    const read = parseReport(JSON.parse(JSON.stringify(asCase(report))));
    expect(read.cases[0]!.trials[0]!.attempts[0]!.mismatch).toEqual(mismatch);
  });

  test('are shown as they were when the expected one changes', async () => {
    const expected = available('Ash');
    const mismatch = await mismatchOf(
      thenChange(
        () => circuitExpect(available('Suite 4')).toMatchObject(expected),
        () => (expected.room.name = 'Cedar'),
      ),
    );
    expect(mismatch).toMatchObject({ path: ['room', 'name'], expected: value('Ash'), actual: value('Suite 4') });
  });

  test.each<[string, (lookups: unknown[]) => void]>([
    ['is cleared', (lookups) => (lookups.length = 0)],
    ['is reordered', (lookups) => lookups.reverse()],
  ])('are shown as they were when a list %s', async (_, change) => {
    const lookups = [{ room: 'Cedar' }, { room: 'Birch' }];
    const mismatch = await mismatchOf(
      thenChange(
        () => circuitExpect(lookups).toEqual([{ room: 'Birch' }]),
        () => change(lookups),
      ),
    );
    expect(mismatch).toMatchObject({ path: [0], expected: missing, actual: value({ room: 'Cedar' }) });
  });

  test('stay masked', async () => {
    const actual = { user: { token: 'sentinel-one' } };
    const mismatch = await mismatchOf(
      thenChange(
        () => circuitExpect(actual).toEqual({ user: { token: 'sentinel-two' } }),
        () => (actual.user = 'sentinel-three' as never),
      ),
    );
    expect(mismatch).toEqual({
      matcher: 'toEqual',
      path: ['user', 'token'],
      expected: value('[REDACTED]'),
      actual: value('[REDACTED]'),
    });
  });

  test('are shown as they were when the check is inside the agent', async () => {
    const seen = available('Suite 4');
    const agent = functionAdapter(
      thenChange(
        () => circuitExpect(seen).toMatchObject(available('Ash')),
        () => (seen.room.name = 'Cedar'),
      ),
    );
    const { trials } = await runTrials(async (env) => void (await runAgent(agent, { input: null }, env)), {
      trials: 1,
    });
    expect(trials[0]).toMatchObject({ verdict: 'fail', mismatch: { actual: value('Suite 4') } });
  });

  test('leave nothing behind when the test catches the failure', async () => {
    const report = await runChecks([
      () => circuitExpect(() => circuitExpect(available('x')).toEqual(available('y'))).toThrow('to deeply equal'),
    ]);
    expect(report).toMatchObject({ verdict: 'pass', planned: 1, passed: 1, failed: 0 });
    expect(report.trials[0]!.attempts).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain('"mismatch":');
  });

  test('are only looked at in a trial, and only after a failure', async () => {
    let looks = 0;
    const counted = { asymmetricMatch: (actual: unknown) => (looks++, actual === 'x') };
    const check = (actual: string) => () => circuitExpect({ a: actual }).toEqual({ a: counted });
    check('x')();
    const forPass = looks;
    looks = 0;
    expect((await runChecks([check('x')])).verdict).toBe('pass');
    expect(looks).toBe(forPass);
    looks = 0;
    expect(check('y')).toThrow();
    // Outside a trial nothing keeps the difference, so nothing asks the matcher again.
    expect(looks).toBe(forPass);
  });
});

describe('values that cannot be changed', () => {
  const room = (name: string) => ({ status: 'available', room: { name } });
  const deepFreeze = <T extends object>(item: T): T => {
    for (const inner of Object.values(item)) if (inner && typeof inner === 'object') deepFreeze(inner);
    return Object.freeze(item);
  };
  const fixed = Object.defineProperty({ status: 'available' }, 'room', { value: { name: 'Ash' }, enumerable: true });
  const nested = { status: 'available', room: Object.freeze({ name: 'Ash' }) };
  const fixtures: [string, object][] = [
    ['a frozen object', Object.freeze(room('Ash'))],
    ['a frozen object inside', nested],
    ['a deeply frozen object', deepFreeze(room('Ash'))],
    ['a sealed object', Object.seal(room('Ash'))],
    ['a property that cannot be configured', fixed],
  ];
  const state = (item: any) => [
    Object.isFrozen(item),
    Object.isSealed(item),
    Object.isExtensible(item),
    Object.getOwnPropertyDescriptors(item),
    item.room && Object.getOwnPropertyDescriptors(item.room),
  ];

  test.each(fixtures)('are compared like others, with %s', async (_, expected) => {
    for (const actual of [room('Suite 4'), deepFreeze(room('Suite 4'))]) {
      const before = structuredClone([state(expected), state(actual)]);
      for (const matcher of ['toMatchObject', 'toEqual', 'toStrictEqual'] as const)
        expect(await mismatchOf(() => (circuitExpect(actual)[matcher] as (item: object) => void)(expected))).toEqual({
          matcher,
          path: ['room', 'name'],
          expected: value('Ash'),
          actual: value('Suite 4'),
        });
      expect([state(expected), state(actual)]).toEqual(before);
    }
  });

  test('show a missing property, one too many and a masked one', async () => {
    const expected = Object.freeze({ a: 1, token: 'sentinel-one' });
    expect(await mismatchOf(() => circuitExpect({ token: 'sentinel-one' }).toMatchObject(expected))).toMatchObject({
      path: ['a'],
      expected: value(1),
      actual: missing,
    });
    expect(await mismatchOf(() => circuitExpect({ ...expected, b: 2 }).toEqual(expected))).toMatchObject({
      path: ['b'],
      expected: missing,
      actual: value(2),
    });
    expect(await mismatchOf(() => circuitExpect({ ...expected, token: 'sentinel-two' }).toEqual(expected))).toEqual({
      matcher: 'toEqual',
      path: ['token'],
      expected: value('[REDACTED]'),
      actual: value('[REDACTED]'),
    });
  });

  test('respect matchers and equality testers', async () => {
    const near = (a: any, b: any) =>
      a?.grams !== undefined && b?.grams !== undefined ? Math.abs(a.grams - b.grams) < 2 && a.of === b.of : undefined;
    circuitExpect.addEqualityTesters([near]);
    const expected = deepFreeze({ at: circuitExpect.any(String), weight: { grams: 1, of: 'x' } });
    const mismatch = await mismatchOf(() =>
      circuitExpect({ at: 'now', weight: { grams: 2, of: 'y' } }).toEqual(expected),
    );
    expect(mismatch).toMatchObject({ path: ['weight', 'of'], expected: value('x'), actual: value('y') });
  });
});

describe('redaction', () => {
  const [mine, theirs] = ['sentinel-one', 'sentinel-two'];
  const redaction = { keys: ['badge'], secrets: ['literal-secret'] };
  const masked = value('[REDACTED]');

  test.each<[string, () => void, (string | number)[]]>([
    ['a sensitive property', () => circuitExpect({ a: { token: mine } }).toEqual({ a: { token: theirs } }), ['a', 'token']], // prettier-ignore
    ["one of the project's own", () => circuitExpect({ badge: mine }).toMatchObject({ badge: theirs }), ['badge']],
    // What is under such a property is masked as a whole, and so are the names in it.
    ['a property inside a sensitive one', () => circuitExpect({ credentials: { user: [mine] } }).toEqual({ credentials: { user: [theirs] } }), ['credentials']], // prettier-ignore
  ])('keeps the place of %s and masks both values', async (_, check, path) => {
    const mismatch = await mismatchOf(check, redaction);
    expect(mismatch).toMatchObject({ path, expected: masked, actual: masked });
    expect(JSON.stringify(mismatch)).not.toMatch(/sentinel|user/);
  });

  test('masks properties inside a value, literals and names', async () => {
    const extra = await mismatchOf(() => circuitExpect([{ room: 'x', token: mine }]).toEqual([]), redaction);
    expect(extra).toMatchObject({ path: [0], expected: missing, actual: value({ room: 'x', token: '[REDACTED]' }) });
    const literal = await mismatchOf(
      () => circuitExpect({ 'a literal-secret': 'is literal-secret' }).toEqual({ 'a literal-secret': 'x' }),
      redaction,
    );
    expect(literal).toMatchObject({ path: ['a [REDACTED]'], expected: value('x'), actual: value('is [REDACTED]') });
  });

  test("uses the project's rules also after Circuit was loaded again in the same worker", async () => {
    vi.resetModules();
    const again = await import('../src/index.js');
    const scope = (await import('../src/assertion-scope.js')).assertionScope;
    expect(scope).not.toBe(assertionScope);
    const { trials } = await again.runTrials(
      ({ findings }) =>
        scope.run({ findings, redaction }, async () => again.expect({ badge: mine }).toEqual({ badge: theirs })),
      { trials: 1 },
    );
    expect(trials[0]!.mismatch).toMatchObject({ path: ['badge'], expected: masked, actual: masked });
  });

  test('says nothing when a value cannot be redacted', async () => {
    const { trials } = await runChecks([() => circuitExpect([{ [mine]: 1, [theirs]: 2 }]).toEqual([])], {
      secrets: [mine, theirs],
    });
    expect(trials[0]).toMatchObject({ verdict: 'fail' });
    expect(trials[0]).not.toHaveProperty('mismatch');
  });
});

/** The terminal's text for one test. */
const asCase = (report: Awaited<ReturnType<typeof runChecks>>): RunReport => ({
  version: 2,
  errors: [],
  exitCode: 1,
  cases: [
    {
      id: 'x',
      name: 'x',
      location: 'x',
      verdict: report.verdict,
      message: '',
      report: { ...report, testId: 'x', fixtureHash: null, configHash: 'x' },
    },
  ],
});
const show = async (checks: (() => void)[], redaction?: Redaction, options = {}) =>
  // As the test itself does before it hands over its report.
  terminal(redactRecord(asCase(await runChecks(checks, redaction, options)), redaction) as RunReport);
const headers = (shown: string) =>
  [...shown.matchAll(/^ {2}(Trials? [\d, ]*\d (?:pass|fail|error))/gm)].map((m) => m[1]);
const differ = (actual: unknown, expected: unknown) => () =>
  circuitExpect({ status: 'ok', room: actual }).toEqual({ status: 'ok', room: expected });

describe('trials that failed alike', () => {
  test('are shown once', async () => {
    const shown = await show([differ('x', 'y'), differ('x', 'y'), differ('x', 'y')]);
    expect(headers(shown)).toEqual(['Trials 1, 2, 3 fail']);
    expect(shown).toMatch(/Property\s+room\n\s+Expected\s+"y"\n\s+Actual\s+"x"/);
    expect(shown).toContain('0/3 passed (0.0%), 3 failed');
  });

  test.each<[string, (() => void)[], string[]]>([
    ['another actual value', [differ('x', 'y'), differ('z', 'y')], ['Trial 1 fail', 'Trial 2 fail']],
    ['another expected value', [differ('x', 'y'), differ('x', 'z')], ['Trial 1 fail', 'Trial 2 fail']],
    ['a value of another type', [differ('3', 'y'), differ(3, 'y')], ['Trial 1 fail', 'Trial 2 fail']],
    [
      'another property',
      [differ('x', 'y'), () => circuitExpect({ status: 'x', room: 1 }).toEqual({ status: 'y', room: 1 })],
      ['Trial 1 fail', 'Trial 2 fail'],
    ],
    [
      'another matcher',
      [
        () => circuitExpect({ room: 'x' }).toEqual({ room: 'y' }),
        () => circuitExpect({ room: 'x' }).toMatchObject({ room: 'y' }),
      ],
      ['Trial 1 fail', 'Trial 2 fail'],
    ],
    [
      'two that are alike among others',
      [differ('x', 'y'), differ('z', 'y'), () => {}, differ('x', 'y')],
      ['Trials 1, 4 fail', 'Trial 2 fail'],
    ],
  ])('are kept apart for %s', async (_, checks, expected) => {
    expect(headers(await show(checks))).toEqual(expected);
  });

  test('are kept apart when an abbreviated message is all there is', async () => {
    const entry = (a: number) => () =>
      circuitExpect([{ first: 'a long first property', second: 'a long second property', a }]).toContainEqual({
        first: 'a long first property',
        second: 'another long property',
        a,
      });
    const report = await runChecks([entry(1), entry(2)]);
    // The premise: nothing in the messages tells the two apart.
    expect(report.trials[0]!.error).toBe(report.trials[1]!.error);
    expect(headers(terminal(asCase(report)))).toEqual(['Trial 1 fail', 'Trial 2 fail']);
  });

  test('are kept apart when a mask or a cut could hide a difference', async () => {
    const token = (actual: string) => () => circuitExpect({ token: actual }).toEqual({ token: 'c' });
    const shown = await show([token('sentinel-a'), token('sentinel-b')]);
    expect(headers(shown)).toEqual(['Trial 1 fail', 'Trial 2 fail']);
    expect(shown).not.toContain('sentinel');
    expect(shown).toMatch(/Property\s+token\n\s+Expected\s+\[REDACTED\]\n\s+Actual\s+\[REDACTED\]/);
    const long = (end: string) => differ('x' + 'z'.repeat(5000) + end, 'y');
    expect(headers(await show([long('a'), long('b')]))).toEqual(['Trial 1 fail', 'Trial 2 fail']);
  });

  test('are shown one by one after a retry, and in verbose output', async () => {
    let calls = 0;
    const flaky = () => {
      if (++calls === 1) throw new InfrastructureError('down');
      differ('x', 'y')();
    };
    const report = await runChecks([flaky, differ('x', 'y'), differ('x', 'y')], undefined, { retries: 1 });
    expect(headers(terminal(asCase(report)))).toEqual(['Trial 1 error', 'Trial 1 fail', 'Trials 2, 3 fail']);
    expect(report).toMatchObject({ planned: 3, failed: 3, errors: 0 });
    expect(headers(terminal(asCase(report), { verbose: true }))).toEqual([
      'Trial 1 error',
      'Trial 1 fail',
      'Trial 2 fail',
      'Trial 3 fail',
    ]);
  });
});

// A small copy of the Roomie app's decision loop. The app's own reports aren't available, so both cases are
// rebuilt from its review: the assertion, the shape of the output and the order of the calls.
const suite = `
import { defineAdapter, expect, InfrastructureError, test } from 'circuit-cli';

const roomie = defineAdapter({
  name: 'roomie',
  capabilities: 'controlled',
  async execute({ start }, { callTool, callModel }) {
    const rooms = await callTool('rooms', {});
    const skipped = [];
    for (;;) {
      const options = rooms.filter((room) => !skipped.some(({ name }) => name === room.name));
      const { text } = await callModel({ options, context: { skipped } });
      const bookings = await callTool('calendar', { room: text });
      if (bookings.length) skipped.push({ name: text, reason: 'busy' });
      else return { status: 'available', room: rooms.find(({ name }) => name === text), skipped, start, minutes: 60 };
    }
  },
});
const room = (name, seats, ...features) => ({ name, seats, features });
const rooms = [
  room('Larch', 8, 'quiet', 'video'),
  room('Ash', 10, 'quiet', 'video'),
  room('Suite 4', 7, 'quiet'),
  room('Cedar', 4, 'whiteboard'),
  room('Birch', 6, 'quiet', 'video'),
];
function plan({ tools, model }, busy, ...choices) {
  tools.mock('rooms', rooms);
  tools.mock('calendar', ({ room }) => (busy.includes(room) ? ['14:00'] : []));
  for (const choice of choices) model.respondWithText(choice);
}
const ask = { input: { start: '14:00' } };
const lookups = ({ events }) =>
  events.flatMap((event) => (event.type === 'tool.requested' && event.name === 'calendar' ? [event.input] : []));

for (const name of ['quiet video call for seven', 'the same request, again'])
  test(name, { trials: 3 }, async ({ run, ...env }) => {
    plan(env, ['Larch'], 'Larch', 'Suite 4');
    const { output } = await run(roomie, ask);
    expect(output).toMatchObject({ status: 'available', room: { name: 'Ash' } });
  });

test('looks up the shortlist only', { trials: 3 }, async ({ run, ...env }) => {
  plan(env, ['Cedar'], 'Cedar', 'Birch');
  expect(lookups(await run(roomie, ask))).toEqual([{ room: 'Birch' }]);
});
test('looks up one calendar', { trials: 3 }, async ({ run, ...env }) => {
  plan(env, ['Cedar'], 'Cedar', 'Birch');
  expect(await run(roomie, ask)).toHaveCalledToolTimes('calendar', 1);
});
test('makes two tool calls', { trials: 3 }, async ({ run, ...env }) => {
  const first = env.trial === 3 ? 'Larch' : 'Cedar';
  plan(env, [first], first, 'Birch');
  expect(await run(roomie, ask)).toHaveToolCallsAtMost(2);
});

test('some alike', { trials: 4, minPassRate: 0.9 }, async ({ run, ...env }) => {
  plan(env, [], ['Suite 4', 'Birch', 'Suite 4', 'Ash'][env.trial - 1]);
  expect((await run(roomie, ask)).output).toMatchObject({ room: { name: 'Ash' } });
});
test('two models', { trials: 2 }, async ({ run, ...env }) => {
  plan(env, [], 'Birch');
  const metadata = { requestedModel: 'model-' + env.trial };
  expect((await run(roomie, { ...ask, metadata })).output).toMatchObject({ room: { name: 'Ash' } });
});
test('checked inside the script', async ({ run, tools, model }) => {
  tools.mock('rooms', rooms);
  model.respond((decision) => {
    expect(decision).toMatchObject({ context: { skipped: [{ name: 'Cedar', reason: 'busy' }] } });
    return { type: 'text', text: 'Birch' };
  });
  await run(roomie, ask);
});
let calls = 0;
test('passes after an outage', { retries: 1 }, async ({ run, ...env }) => {
  plan(env, [], 'Ash');
  if (++calls === 1) throw new InfrastructureError('down');
  expect((await run(roomie, ask)).output).toMatchObject({ room: { name: 'Ash' } });
});
test('leaks nothing', { trials: 2, redaction: { secrets: ['sentinel-literal'] } }, async ({ run, ...env }) => {
  plan(env, [], 'Ash');
  const { output } = await run(roomie, { input: { start: 'at sentinel-literal' } });
  expect({ ...output, guest: { apiKey: 'sentinel-key-' + env.trial } }).toMatchObject({
    start: 'at sentinel-literal',
    guest: { apiKey: 'sentinel-other' },
  });
});
for (const key of ['path', 'mismatch', 'expected', 'actual'])
  test('masks ' + key, { trials: 2, redaction: { keys: [key], secrets: ['sentinel-owner'] } }, () => {
    const owner = 'sentinel-owner';
    expect({ owner, hour: 15 }).toEqual({ owner, hour: 12 });
  });
`;

let sandbox: CliSandbox, stdout: string, junit: string, saved: any, reportPath: string;
beforeAll(async () => {
  sandbox = createCliSandbox('circuit-differs-');
  writeFileSync(join(sandbox.dir, 'rooms.circuit.test.ts'), suite);
  const args = ['test', '--output', 'json=run.json', '--output', 'junit=run.xml'];
  let errors = '';
  const code = await new Promise((done) =>
    execFile(
      process.execPath,
      [sandbox.cli, ...args],
      { cwd: sandbox.dir, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' } },
      (error, out, err) => {
        stdout = out;
        errors = err;
        done(error ? error.code : 0);
      },
    ),
  );
  // A report that can't be written ends the run with 2, and says why.
  expect(code, stdout + errors).toBe(1);
  reportPath = join(sandbox.dir, 'run.json');
  junit = readFileSync(join(sandbox.dir, 'run.xml'), 'utf8');
  saved = JSON.parse(readFileSync(reportPath, 'utf8'));
}, 60_000);
afterAll(() => sandbox?.remove());

/** The terminal's lines about one test, without the indentation. */
function shownFor(name: string) {
  const lines = stdout.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`FAIL ${name} (`) || line.startsWith(`PASS ${name} (`));
  expect(start).toBeGreaterThan(-1);
  const end = lines.findIndex((line, index) => index > start && !line.startsWith('  '));
  return lines.slice(start, end).map((line) => line.trim());
}
const savedCase = (name: string) => saved.cases.find((item: any) => item.name === name);
const evidence = (name: string): string[] =>
  savedCase(name).report.trials.map(({ artifacts }: any) => {
    expect(artifacts).toHaveLength(1);
    return artifacts[0];
  });
const count = (all: string, part: string) => all.split(part).length - 1;

describe('a run of the command', () => {
  const ash = {
    matcher: 'toMatchObject',
    path: ['room', 'name'],
    expected: { value: 'Ash' },
    actual: { value: 'Suite 4' },
  };

  test('shows Suite 4 in place of Ash, once for three trials', async () => {
    const name = 'quiet video call for seven';
    const shown = shownFor(name).join('\n');
    // The line that hid it.
    expect(savedCase(name).report.trials[0].error).toBe(
      "expected { status: 'available', …(4) } to match object { status: 'available', …(1) }\n" +
        '(5 matching properties omitted from actual)',
    );
    expect(shown).toContain('Trials 1, 2, 3 fail');
    expect(shown).toMatch(/Property\s+room\.name\nExpected\s+"Ash"\nActual\s+"Suite 4"/);
    expect(count(shown, '"Suite 4"')).toBe(1);
    // Each trial still names its own file.
    const files = evidence(name);
    expect(new Set(files).size).toBe(3);
    for (const [index, file] of files.entries())
      expect(shown).toMatch(new RegExp(`Trial ${index + 1}\\n[^]*?${file.replace(/[\\.]/g, '\\$&')}`));
    expect(shown).toContain('0/3 passed (0.0%), 3 failed');
    expect(shown).not.toContain('seats');
  });

  test('has the same in the report, for every trial', async () => {
    for (const report of [parseReport(saved), await loadReport(reportPath)]) {
      const item = report.cases.find(({ name }) => name === 'quiet video call for seven')!;
      expect(item.counts).toMatchObject({ planned: 3, failed: 3, passed: 0 });
      expect(item.trials.map(({ attempts }) => (attempts[0] as any).mismatch)).toEqual([ash, ash, ash]);
      expect(new Set(item.trials.map(({ attempts }) => attempts[0]!.records[0]!.id)).size).toBe(3);
    }
    expect(savedCase('quiet video call for seven').report.trials[2].mismatch).toEqual(ash);
  });

  test('has it in the text for CI, in the page and in the message of a plain Vitest run', () => {
    expect(junit).toContain('Expected  &quot;Ash&quot;');
    const { message } = savedCase('quiet video call for seven');
    expect(message).toContain('Trials 1, 2, 3 room.name: expected "Ash", actual "Suite 4"');
    const page = renderReport('run.json', parseReport(saved));
    expect(page).toContain('room.name');
    expect(page).toMatch(/Actual<\/p><pre>&quot;Suite 4&quot;/);
  });

  test('keeps the same failure of another test apart', () => {
    expect(shownFor('the same request, again').join('\n')).toContain('Trials 1, 2, 3 fail');
    expect(count(stdout, 'Actual    "Suite 4"')).toBe(3);
  });

  test('shows the lookup of Cedar as the entry too many', () => {
    const shown = shownFor('looks up the shortlist only').join('\n');
    expect(shown).toContain('Trials 1, 2, 3 fail');
    expect(shown).toMatch(/Property\s+\[0\]\nExpected\s+\(nothing\)\nActual\s+\{"room":"Cedar"\}/);
    expect(savedCase('looks up the shortlist only').report.trials[1].mismatch).toEqual({
      matcher: 'toEqual',
      path: [0],
      expected: { missing: true },
      actual: { value: { room: 'Cedar' } },
    });
    expect(evidence('looks up the shortlist only').every((file) => shown.includes(file))).toBe(true);
  });

  test('lists the calls behind a count, and does not say which one is wrong', () => {
    const shown = shownFor('looks up one calendar').join('\n');
    expect(shown).toContain('Trials 1, 2, 3 fail');
    expect(shown).toContain('toHaveCalledToolTimes calendar call count expected 1 observed 2');
    expect(shown).toMatch(/event \d+ calendar \{"room":"Cedar"\}\nevent \d+ calendar \{"room":"Birch"\}/);
    // The report has the same link: the finding names the events, and the record has them.
    const [attempt] = savedCase('looks up one calendar').report.trials[0].attempts;
    const { evidenceIds } = attempt.findings[0];
    const cited = attempt.records[0].events.filter(({ id }: any) => evidenceIds.includes(id));
    expect(cited.map(({ input }: any) => input)).toEqual([{ room: 'Cedar' }, { room: 'Birch' }]);
  });

  test('keeps equal counts of different calls apart', () => {
    const shown = shownFor('makes two tool calls').join('\n');
    expect(shown).toContain('Trials 1, 2 fail');
    expect(shown).toContain('Trial 3 fail');
    expect(shown).toContain('{"room":"Larch"}');
  });

  test('keeps other failures, other models and passes apart', () => {
    const some = shownFor('some alike');
    expect(some.filter((line) => /^Trials? .* fail/.test(line)).map((line) => line.split(' fail')[0])).toEqual([
      'Trials 1, 3',
      'Trial 2',
    ]);
    expect(some.join('\n')).toContain('1/4 passed (25.0%), 3 failed');
    const models = shownFor('two models').filter((line) => /^Trials? .* fail/.test(line));
    expect(models.map((line) => line.split(' fail')[0])).toEqual(['Trial 1', 'Trial 2']);
  });

  test('shows a check that failed inside the agent', () => {
    const shown = shownFor('checked inside the script').join('\n');
    expect(shown).toMatch(/Property\s+context\.skipped\[0\]\nExpected\s+\{"name":"Cedar","reason":"busy"\}/);
    expect(shown).toMatch(/Actual\s+\(nothing\)/);
  });

  test('keeps a retry as it was', () => {
    const shown = shownFor('passes after an outage');
    expect(shown[0]).toMatch(/^PASS/);
    expect(savedCase('passes after an outage').report).toMatchObject({ planned: 1, passed: 1 });
    expect(savedCase('passes after an outage').report.trials[0].attempts).toHaveLength(2);
  });

  test('shows no secret anywhere', () => {
    const shown = shownFor('leaks nothing').join('\n');
    expect(shown).toMatch(/Property\s+guest\.apiKey\nExpected\s+\[REDACTED\]\nActual\s+\[REDACTED\]/);
    expect(shown).toContain('Trial 1 fail');
    expect(shown).toContain('Trial 2 fail');
    for (const output of [stdout, junit, JSON.stringify(saved), renderReport('run.json', parseReport(saved))])
      expect(output).not.toContain('sentinel');
  });

  // A rule for keys also finds the fields of the report itself.
  test.each(['path', 'mismatch', 'expected', 'actual'])(
    'leaves out a difference whose %s is masked, and keeps the failure',
    async (key) => {
      const name = 'masks ' + key;
      const item = (await loadReport(reportPath)).cases.find((item) => item.name === name)!;
      expect([item.verdict, item.counts.failed]).toEqual(['fail', 2]);
      for (const { attempts } of item.trials) {
        expect(attempts[0]).not.toHaveProperty('mismatch');
        expect(attempts[0]!.error).toMatch(/^expected \{.*hour: 15 \} to deeply equal \{.*hour: 12 \}$/);
      }
      const verbose = terminal({ ...saved, cases: [savedCase(name)] }, { verbose: true });
      const inXml = junit.split('<testcase ').find((part) => part.includes(`name="${name}"`))!;
      for (const text of [shownFor(name).join('\n'), verbose, inXml]) {
        // Nothing says that the two failed alike.
        expect(text).toContain('Trial 2 fail');
        expect(text).toMatch(/hour: 15 \} to deeply equal \{.*hour: 12 \}/);
        expect(text).not.toMatch(/Property|Expected|Actual/);
      }
    },
  );

  test('changes nothing for a comparison, and reads a report without the field', () => {
    const older = structuredClone(saved);
    for (const { report } of older.cases)
      for (const trial of report.trials) for (const item of [trial, ...trial.attempts]) delete item.mismatch;
    expect(JSON.stringify(older)).not.toContain('"mismatch":');
    // The pairs hold the cases themselves, so compare what was decided about them.
    const decided = (before: unknown) => {
      const { pairs, ...rest } = pairReports(parseReport(before), parseReport(saved));
      return { ...rest, pairs: pairs.map(({ before: _before, after: _after, ...pair }) => pair) };
    };
    expect(decided(older)).toEqual(decided(saved));
    expect(parseReport(older).cases.map(({ counts }) => counts)).toEqual(
      parseReport(saved).cases.map(({ counts }) => counts),
    );
    // A diagnostic that can't be read is no reason to refuse a report.
    older.cases[0].report.trials[0].attempts[0].mismatch = '[REDACTED]';
    expect(parseReport(older).cases[0]!.trials[0]!.attempts[0]).not.toHaveProperty('mismatch');
  });
});
