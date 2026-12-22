// circuit review: walks a judge's unreviewed cases in the terminal and saves the answers.
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { findJudge } from '../judge-discovery.js';
import type { Config } from '../config.js';
import { eligibleForReview, reviewCases, type ReviewIO } from '../case-review.js';
import { caseRecord, defaultCaseFile, readJudgeCaseLines, writeJudgeCaseLines } from '../judge-cases.js';

export interface ReviewCommand {
  judge?: string;
  /** The case file. Default `judges/<judge>/cases.jsonl`. */
  cases?: string;
  project?: Pick<Partial<Config>, 'judges'>;
  blind?: boolean;
  ambiguous?: boolean;
  root?: string;
  io?: ReviewIO;
}

/** Reads answers line by line from stdin. The end of input counts as quit. */
function terminalIO(): ReviewIO & { close(): void } {
  const lines = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
  return {
    async ask(question, optional) {
      process.stdout.write(question);
      const next = await lines.next();
      return next.done ? (optional ? '' : 'q') : String(next.value);
    },
    print: (text) => console.log(text),
    close: () => void lines.return?.(),
  };
}

export async function reviewCommand(command: ReviewCommand) {
  if (!command.judge && !command.cases) throw Error('Specify --judge <name> or --cases <path>.');
  const root = resolve(command.root ?? process.cwd());
  const path = resolve(root, command.cases ?? defaultCaseFile(command.judge!, root));
  const lines = readJudgeCaseLines(path);
  const terminal = command.io ? undefined : terminalIO();
  const io = command.io ?? terminal!;
  try {
    const pending = lines.filter(line => eligibleForReview(line.case, command.ambiguous));
    if (!pending.length) {
      io.print(
        !lines.length
          ? `No cases in ${path}.`
          : command.ambiguous
            ? `No ambiguous cases in ${path}.`
            : `Every case in ${path} is reviewed.`,
      );
      return;
    }
    const rubric =
      command.blind && command.judge
        ? (
            await findJudge(command.judge, {
              root,
              pattern: command.project?.judges,
            })
          ).judge.rubric
        : undefined;
    if (command.blind) {
      for (const { case: { criterion } } of pending) {
        if (typeof criterion !== 'string') continue;
        if (!command.judge) throw Error('Specify --judge <name> to resolve named rubric entries for blind review.');
        if (!rubric || !Object.hasOwn(rubric, criterion)) {
          throw Error(`Unknown rubric criterion ${JSON.stringify(criterion)}. Check --judge and --cases.`);
        }
      }
    }
    const { lines: updated, summary } = await reviewCases(lines, io, {
      ...command,
      rubric,
      resolveRecord: (item) => caseRecord(item, path),
    });
    await writeJudgeCaseLines(path, updated);
    io.print(
      `\nSaved ${path}: ${summary.accepted} accepted, ${summary.flipped} flipped, ${summary.resolved ? summary.resolved + ' inconclusive resolved, ' : ''}${summary.deleted} deleted, ` +
        `${summary.remaining} still unreviewed.`,
    );
    return summary;
  } finally {
    terminal?.close();
  }
}
