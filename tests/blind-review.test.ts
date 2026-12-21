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
