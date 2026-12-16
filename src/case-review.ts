// The review loop behind `circuit review`: shows each unreviewed case with its proposed verdict and
// takes accept, flip, skip, delete or quit. Input and output are passed in, so the loop is testable
// without a terminal.
import type { JudgeCase, JudgeCaseLine } from './judge-cases.js';

export interface ReviewIO {
  /** Asks one question and returns the answer. */
  ask(question: string): Promise<string>;
  print(text: string): void;
}

export interface ReviewSummary {
  accepted: number;
  flipped: number;
  deleted: number;
  skipped: number;
  /** Unreviewed cases left after the session, including skipped ones and any after a quit. */
  remaining: number;
}

const actions = { a: 'accept', f: 'flip', s: 'skip', d: 'delete', q: 'quit' } as const;
type Action = (typeof actions)[keyof typeof actions];

function show(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** A case as a person reads it in the terminal. */
export function describeCase(item: JudgeCase, position: string) {
  const criterion = typeof item.criterion === 'string' ? item.criterion : item.criterion.criterion;
  const lines = [
    `Case ${position}: ${item.id}`,
    `Criterion: ${criterion}`,
    ...(item.task ? [`Task: ${item.task}`] : []),
    ...(item.record !== undefined
      ? [`Record: ${item.record}`]
      : [
          `Input: ${show(item.input)}`,
          ...(item.toolCalls?.length ? [`Tool calls: ${show(item.toolCalls)}`] : []),
          `Output: ${show(item.output)}`,
        ]),
    ...(item.note ? [`Change: ${item.note}`] : []),
    `Proposed verdict: ${item.expected}`,
  ];
  return lines.join('\n');
}

async function choose(io: ReviewIO, canFlip: boolean): Promise<Action> {
  const prompt = canFlip ? '[a]ccept, [f]lip, [s]kip, [d]elete, [q]uit? ' : '[a]ccept, [s]kip, [d]elete, [q]uit? ';
  for (;;) {
    const key = (await io.ask(prompt)).trim().toLowerCase().charAt(0) as keyof typeof actions;
    const action = actions[key];
    if (action && (action !== 'flip' || canFlip)) return action;
    io.print(canFlip ? 'Type a, f, s, d or q.' : 'Type a, s, d or q. An inconclusive case has no opposite to flip to.');
  }
}

/**
 * Walks the unreviewed cases in file order. Accept marks a case reviewed; flip swaps pass and fail
 * and marks it reviewed; delete removes it; skip leaves it unreviewed; quit stops and keeps the
 * answers given so far. Returns the new lines; untouched ones keep their original text.
 */
export async function reviewCases(lines: readonly JudgeCaseLine[], io: ReviewIO) {
  const pending = lines.filter((line) => !line.case.reviewed);
  const summary: ReviewSummary = { accepted: 0, flipped: 0, deleted: 0, skipped: 0, remaining: 0 };
  const result: JudgeCaseLine[] = [];
  let quit = false;
  let index = 0;
  for (const line of lines) {
    if (line.case.reviewed || quit) {
      result.push(line);
      continue;
    }
    index++;
    io.print('\n' + describeCase(line.case, `${index} of ${pending.length}`));
    const action = await choose(io, line.case.expected !== 'inconclusive');
    if (action === 'quit') {
      quit = true;
      result.push(line);
    } else if (action === 'delete') summary.deleted++;
    else if (action === 'skip') {
      summary.skipped++;
      result.push(line);
    } else {
      const expected =
        action === 'flip' ? (line.case.expected === 'pass' ? 'fail' : 'pass') : line.case.expected;
      summary[action === 'flip' ? 'flipped' : 'accepted']++;
      result.push({ case: { ...line.case, expected, reviewed: true } });
    }
  }
  summary.remaining = result.filter((line) => !line.case.reviewed).length;
  return { lines: result, summary };
}
