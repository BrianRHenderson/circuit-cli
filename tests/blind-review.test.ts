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
    const answers2 = ['p', ''];
    const second = await reviewCases(
      first.lines,
      { print() {}, ask: async () => answers2.shift()! },
      { blind: true, ambiguous: true },
    );
    expect(second.lines[0]!.case).toMatchObject({
      proposal: 'fail',
      reviewDecision: 'pass',
      expected: 'pass',
      reviewed: true,
    });
  });
});
