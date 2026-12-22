// The review loop behind `circuit review`: shows each unreviewed case with its proposed verdict and
// takes accept, flip, skip, delete or quit. Input and output are passed in, so the loop is testable
// without a terminal.
import type { JudgeCase, JudgeCaseLine } from './judge-cases.js';

export function eligibleForReview(item: JudgeCase, ambiguousOnly = false) {
  return !item.reviewed && (!ambiguousOnly || item.reviewDecision === 'ambiguous');
}

export interface ReviewIO {
  /** Asks one question and returns the answer. */
  ask(question: string, optional?: boolean): Promise<string>;
  print(text: string): void;
}

export interface ReviewSummary {
  accepted: number;
  flipped: number;
  resolved?: number;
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
function describeCase(item: JudgeCase, position: string, blind = false, rubric?: Record<string, unknown>) {
  const criterion = typeof item.criterion === 'string' ? (rubric?.[item.criterion] ?? item.criterion) : item.criterion;
  const { criterion: text, ...detail } =
    criterion && typeof criterion === 'object' && 'criterion' in criterion ? criterion : { criterion };
  const lines = [
    blind ? `Case ${position}` : `Case ${position}: ${item.id}`,
    `Criterion: ${show(text)}`,
    ...(blind && Object.keys(detail).length ? [`Rubric: ${show(detail)}`] : []),
    ...(item.task ? [`Task: ${item.task}`] : []),
    ...(item.record !== undefined
      ? [`Record: ${item.record}`]
      : [
          `Input: ${show(item.input)}`,
          ...(item.toolCalls?.length ? [`Tool calls: ${show(item.toolCalls)}`] : []),
          `Output: ${show(item.output)}`,
        ]),
    ...(!blind && item.note ? [`Change: ${item.note}`] : []),
    ...(!blind && item.reviewDecision === 'ambiguous' ? ['Marked ambiguous in blind review'] : []),
    ...(!blind && item.reviewNote ? [`Reviewer note: ${item.reviewNote}`] : []),
    ...(!blind ? [`Proposed verdict: ${item.expected}`] : []),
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
 * The first independent decision to keep on a case. An existing value always wins. A case still
 * pending as ambiguous without one was saved before the field existed; only blind review sets
 * `ambiguous`, and an ambiguous case stays unreviewed, so its first blind decision was ambiguous.
 * Other older cases get nothing, because their first decision can't be told from the file.
 */
function firstDecision(item: JudgeCase, blindDecision?: 'pass' | 'fail' | 'ambiguous') {
  const first =
    item.firstReviewDecision ??
    (item.reviewDecision === 'ambiguous' && !item.reviewed ? 'ambiguous' : undefined) ??
    blindDecision;
  return first ? { firstReviewDecision: first } : {};
}

/**
 * Walks the unreviewed cases in file order. Accept marks a case reviewed; flip swaps pass and fail
 * and marks it reviewed; delete removes it; skip leaves it unreviewed; quit stops and keeps the
 * answers given so far. Returns the new lines; untouched ones keep their original text.
 */
export async function reviewCases(
  lines: readonly JudgeCaseLine[],
  io: ReviewIO,
  options: {
    blind?: boolean;
    ambiguous?: boolean;
    rubric?: Record<string, unknown>;
    resolveRecord?: (item: JudgeCase) => Promise<{ input?: unknown; output?: unknown }>;
  } = {},
) {
  const eligible = (line: JudgeCaseLine) => eligibleForReview(line.case, options.ambiguous);
  const pending = lines.filter(eligible);
  const summary: ReviewSummary = { accepted: 0, flipped: 0, deleted: 0, skipped: 0, remaining: 0 };
  const result: JudgeCaseLine[] = [];
  let quit = false;
  let index = 0;
  for (const line of lines) {
    if (!eligible(line) || quit) {
      result.push(line);
      continue;
    }
    index++;
    let display = line.case;
    if (options.blind && line.case.record && options.resolveRecord) {
      try {
        const { input, output } = await options.resolveRecord(line.case);
        display = { ...line.case, record: undefined, input, output };
      } catch {
        // The path and raw loader message may reveal the proposed verdict.
        io.print(`Case ${index} of ${pending.length}: unable to load the record. Check the file and retry.`);
        result.push(line);
        summary.skipped++;
        continue;
      }
    }
    io.print('\n' + describeCase(display, `${index} of ${pending.length}`, options.blind, options.rubric));
    if (options.blind) {
      let decision: 'pass' | 'fail' | 'ambiguous' | 'quit';
      for (;;) {
        const answer = (await io.ask('[p]ass, [f]ail, [a]mbiguous, [q]uit? ')).trim().toLowerCase();
        if (answer === 'p' || answer === 'pass') {
          decision = 'pass';
          break;
        }
        if (answer === 'f' || answer === 'fail') {
          decision = 'fail';
          break;
        }
        if (answer === 'a' || answer === 'ambiguous') {
          decision = 'ambiguous';
          break;
        }
        if (answer === 'q' || answer === 'quit') {
          decision = 'quit';
          break;
        }
        io.print('Type p, f, a or q.');
      }
      if (decision === 'quit') {
        quit = true;
        result.push(line);
        continue;
      }
      const proposal = line.case.proposal ?? line.case.expected;
      io.print(`Proposed verdict: ${proposal}`);
      if (proposal === 'inconclusive' && decision !== 'ambiguous') {
        io.print(`Your ${decision} replaces the inconclusive proposal. To keep one inconclusive, mark it ambiguous and confirm it in normal review.`);
      }
      if (line.case.note) io.print(`Change: ${line.case.note}`);
      if (line.case.reviewNote) io.print(`Previous reviewer note: ${line.case.reviewNote}`);
      const note = (await io.ask('Reviewer note (optional): ', true)).trim();
      result.push({
        case: {
          ...line.case,
          proposal,
          ...firstDecision(line.case, decision),
          reviewDecision: decision,
          ...(note ? { reviewNote: note } : {}),
          expected: decision === 'ambiguous' ? line.case.expected : decision,
          reviewed: decision !== 'ambiguous',
        },
      });
      if (decision === 'ambiguous') summary.skipped++;
      else if (decision === proposal) summary.accepted++;
      else if (proposal === 'inconclusive') summary.resolved = (summary.resolved ?? 0) + 1;
      else summary.flipped++;
      continue;
    }
    const action = await choose(io, line.case.expected !== 'inconclusive');
    if (action === 'quit') {
      quit = true;
      result.push(line);
    } else if (action === 'delete') summary.deleted++;
    else if (action === 'skip') {
      summary.skipped++;
      result.push(line);
    } else {
      const expected = action === 'flip' ? (line.case.expected === 'pass' ? 'fail' : 'pass') : line.case.expected;
      summary[action === 'flip' ? 'flipped' : 'accepted']++;
      result.push({
        case: {
          ...line.case,
          expected,
          reviewed: true,
          ...(line.case.reviewDecision === 'ambiguous'
            ? {
                ...firstDecision(line.case),
                reviewDecision: expected === 'inconclusive' ? undefined : expected,
              }
            : {}),
        },
      });
    }
  }
  summary.remaining = result.filter((line) => !line.case.reviewed).length;
  return { lines: result, summary };
}
