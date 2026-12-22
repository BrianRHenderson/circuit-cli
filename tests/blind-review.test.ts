import { describe, it, expect } from 'vitest';
import { reviewCases } from '../src/case-review.js';
import { parseJudgeCaseLines } from '../src/judge-cases.js';

describe('blind review', () => {
  it('hides proposal clues until an independent decision and persists ambiguity for later resolution', async () => {
    const lines = parseJudgeCaseLines(
      JSON.stringify({
        id: 'fail-hint',
        criterion: 'rule',
        input: 'question',
        output: 'answer',
        expected: 'fail',
        note: 'made it fail',
      }),
    );
    const events: string[] = [];
    const answers = ['a', 'needs context'];
    const io = {
      print: (s: string) => events.push(s),
      ask: async (s: string) => {
        events.push(s);
        return answers.shift()!;
      },
    };
    const first = await reviewCases(lines, io, { blind: true });
    expect(events[0]).not.toMatch(/fail|hint|made it/);
    expect(first.lines[0]!.case).toMatchObject({
      proposal: 'fail',
      reviewDecision: 'ambiguous',
      reviewNote: 'needs context',
      reviewed: false,
    });
    events.length = 0;
    const answers2 = ['p', ''];
    const second = await reviewCases(
      first.lines,
      { print: (s) => events.push(s), ask: async () => answers2.shift()! },
      { blind: true, ambiguous: true },
    );
    expect(events[0]).not.toContain('needs context');
    expect(events).toContain('Previous reviewer note: needs context');
    expect(second.lines[0]!.case).toMatchObject({
      proposal: 'fail',
      reviewDecision: 'pass',
      reviewNote: 'needs context',
      expected: 'pass',
      reviewed: true,
    });
  });
  it('keeps answers on either side of an unreadable record and hides its filename', async () => {
    const base = { criterion: 'rule', expected: 'pass', reviewed: false };
    const lines = parseJudgeCaseLines([
      { ...base, id: 'one', input: 'x', output: 'a' },
      { ...base, id: 'two', record: 'fail-hint.json' },
      { ...base, id: 'three', input: 'y', output: 'b' },
    ].map(item => JSON.stringify(item)).join('\n'));
    const printed: string[] = [];
    const answers = ['p', '', 'f', ''];
    const result = await reviewCases(lines, {
      print: s => printed.push(s), ask: async () => answers.shift()!,
    }, {
      blind: true,
      rubric: { rule: { criterion: 'Be precise', required: ['units'] } },
      resolveRecord: async () => { throw Error('fail-hint.json'); },
    });
    expect(result.lines.map(l => l.case.reviewDecision)).toEqual(['pass', undefined, 'fail']);
    expect(result.lines[1]).toBe(lines[1]);
    expect(printed.join(' ')).toContain('Case 2 of 3: unable to load');
    expect(printed.join(' ')).not.toContain('fail-hint');
    expect(printed[0]).toContain('Criterion: Be precise');
    expect(printed[0]).toContain('units');
    expect(result.summary).toMatchObject({ skipped: 1, remaining: 1 });
  });

  it('keeps normal inline criteria concise', async () => {
    const lines = parseJudgeCaseLines(JSON.stringify({
      id: 'one', criterion: { criterion: 'Be precise', required: ['units'] },
      expected: 'pass', reviewed: false, input: 'x', output: 'y',
    }));
    const printed: string[] = [];
    await reviewCases(lines, { print: s => printed.push(s), ask: async () => 'q' });
    expect(printed[0]).toContain('Criterion: Be precise');
    expect(printed[0]).not.toContain('required');
  });
});

describe('first independent review decision', () => {
  const scripted = (answers: string[], printed: string[] = []) => ({
    print: (s: string) => printed.push(s),
    ask: async () => answers.shift() ?? 'q',
  });
  const caseLine = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ id: 'c', criterion: 'rule', input: 'x', output: 'y', expected: 'fail', ...extra });

  it.each([
    ['p', 'pass'],
    ['f', 'fail'],
    ['a', 'ambiguous'],
  ] as const)('records the first blind decision %s', async (answer, decision) => {
    const { lines } = await reviewCases(parseJudgeCaseLines(caseLine()), scripted([answer, '']), { blind: true });
    expect(lines[0]!.case).toMatchObject({ proposal: 'fail', firstReviewDecision: decision, reviewDecision: decision });
  });

  it('keeps the first decision when a blind review resolves an ambiguous case', async () => {
    const first = await reviewCases(parseJudgeCaseLines(caseLine()), scripted(['a', 'unclear']), { blind: true });
    const second = await reviewCases(first.lines, scripted(['p', '']), { blind: true, ambiguous: true });
    expect(second.lines[0]!.case).toMatchObject({
      proposal: 'fail',
      firstReviewDecision: 'ambiguous',
      reviewDecision: 'pass',
      reviewNote: 'unclear',
      expected: 'pass',
      reviewed: true,
    });
  });

  it('keeps the first decision across repeated ambiguous blind reviews', async () => {
    const first = await reviewCases(parseJudgeCaseLines(caseLine()), scripted(['a', '']), { blind: true });
    const second = await reviewCases(first.lines, scripted(['a', '']), { blind: true, ambiguous: true });
    const third = await reviewCases(second.lines, scripted(['f', '']), { blind: true, ambiguous: true });
    expect(third.lines[0]!.case).toMatchObject({ firstReviewDecision: 'ambiguous', reviewDecision: 'fail' });
  });

  it('keeps the first decision when ordinary --ambiguous review resolves the case, and shows its status', async () => {
    const first = await reviewCases(parseJudgeCaseLines(caseLine()), scripted(['a', 'unclear']), { blind: true });
    const printed: string[] = [];
    const second = await reviewCases(first.lines, scripted(['f'], printed), { ambiguous: true });
    expect(printed[0]).toContain('Proposed verdict: fail');
    expect(printed[0]).toContain('Marked ambiguous in blind review');
    expect(printed[0]).toContain('Reviewer note: unclear');
    expect(second.lines[0]!.case).toMatchObject({
      proposal: 'fail',
      firstReviewDecision: 'ambiguous',
      reviewDecision: 'pass',
      reviewNote: 'unclear',
      expected: 'pass',
      reviewed: true,
    });
  });

  it('does not record an ordinary review as an independent decision', async () => {
    const { lines } = await reviewCases(parseJudgeCaseLines(caseLine()), scripted(['a']));
    expect(lines[0]!.case.firstReviewDecision).toBeUndefined();
    expect(lines[0]!.case.reviewDecision).toBeUndefined();
  });

  it('infers ambiguous only for a legacy case still pending as ambiguous, and nothing for resolved ones', async () => {
    const lines = parseJudgeCaseLines(
      [
        caseLine({ id: 'pending', reviewed: false, proposal: 'fail', reviewDecision: 'ambiguous' }),
        caseLine({ id: 'done', reviewed: true, proposal: 'fail', reviewDecision: 'pass', expected: 'pass' }),
      ].join('\n'),
    );
    expect(lines[0]!.case.firstReviewDecision).toBeUndefined();
    const { lines: updated } = await reviewCases(lines, scripted(['p', '']), { blind: true, ambiguous: true });
    expect(updated[0]!.case).toMatchObject({ firstReviewDecision: 'ambiguous', reviewDecision: 'pass' });
    expect(updated[1]).toBe(lines[1]);
    expect(updated[1]!.case.firstReviewDecision).toBeUndefined();
  });

  it('never shows earlier labels or notes before the blind decision', async () => {
    const lines = parseJudgeCaseLines(
      caseLine({ proposal: 'fail', reviewDecision: 'ambiguous', firstReviewDecision: 'ambiguous', reviewNote: 'secret-note', note: 'made-it-fail' }),
    );
    const printed: string[] = [];
    const asked: string[] = [];
    let decided = false;
    await reviewCases(
      lines,
      {
        print: (s) => printed.push(s),
        ask: async (q) => {
          asked.push(q);
          if (!decided) {
            decided = true;
            expect(printed.join('\n')).not.toMatch(/ambiguous|secret-note|made-it-fail|fail/i);
            return 'p';
          }
          return '';
        },
      },
      { blind: true, ambiguous: true },
    );
    expect(decided).toBe(true);
  });

  it('counts a conclusive blind verdict on an inconclusive proposal separately', async () => {
    const printed: string[] = [];
    const result = await reviewCases(
      parseJudgeCaseLines(caseLine({ expected: 'inconclusive' })),
      scripted(['p', ''], printed),
      { blind: true },
    );
    expect(result.summary).toMatchObject({ resolved: 1, flipped: 0, accepted: 0 });
    expect(result.lines[0]!.case).toMatchObject({ proposal: 'inconclusive', expected: 'pass', reviewed: true });
    expect(printed[printed.indexOf('Proposed verdict: inconclusive') + 1]).toContain('normal review');
  });

  it('keeps the first decision when normal review confirms an inconclusive proposal', async () => {
    const first = await reviewCases(
      parseJudgeCaseLines(caseLine({ expected: 'inconclusive' })),
      scripted(['a', '']),
      { blind: true },
    );
    expect(first.lines[0]!.case).toMatchObject({ proposal: 'inconclusive', expected: 'inconclusive', reviewed: false });
    const second = await reviewCases(first.lines, scripted(['a']), { ambiguous: true });
    expect(second.lines[0]!.case).toMatchObject({ firstReviewDecision: 'ambiguous', expected: 'inconclusive', reviewed: true });
    expect(second.lines[0]!.case.reviewDecision).toBeUndefined();
  });

  it('rejects an unknown firstReviewDecision value', () => {
    expect(() => parseJudgeCaseLines(caseLine({ firstReviewDecision: 'maybe' }))).toThrow();
  });
});

describe('review command persistence', () => {
  it('saves the first decision, keeps it on resume and leaves untouched lines byte for byte', async () => {
    const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { reviewCommand } = await import('../src/commands/review.js');
    const dir = mkdtempSync(join(tmpdir(), 'circuit-review-'));
    const path = join(dir, 'cases.jsonl');
    const untouched = '{"id":"keep",  "criterion":{"criterion":"rule"},"input":"x","output":"y","expected":"pass","reviewed":true}';
    writeFileSync(
      path,
      [JSON.stringify({ id: 'a', criterion: { criterion: 'rule' }, input: 'x', output: 'y', expected: 'fail' }), untouched,
        JSON.stringify({ id: 'b', criterion: { criterion: 'rule' }, input: 'x', output: 'z', expected: 'pass' })].join('\n') + '\n',
    );
    const io = (answers: string[]) => ({ print: () => {}, ask: async () => answers.shift() ?? 'q' });
    // Ambiguous on the first case, then quit before the second.
    await reviewCommand({ cases: path, blind: true, io: io(['a', 'why', 'q']) });
    let saved = readFileSync(path, 'utf8').trim().split('\n');
    expect(JSON.parse(saved[0]!)).toMatchObject({ firstReviewDecision: 'ambiguous', reviewDecision: 'ambiguous' });
    expect(saved[1]).toBe(untouched);
    expect(JSON.parse(saved[2]!).firstReviewDecision).toBeUndefined();
    // Resume: ordinary resolution of the ambiguous case.
    await reviewCommand({ cases: path, ambiguous: true, io: io(['a']) });
    saved = readFileSync(path, 'utf8').trim().split('\n');
    expect(JSON.parse(saved[0]!)).toMatchObject({
      proposal: 'fail', firstReviewDecision: 'ambiguous', reviewDecision: 'fail', reviewNote: 'why', reviewed: true,
    });
    expect(saved[1]).toBe(untouched);
  });
});
