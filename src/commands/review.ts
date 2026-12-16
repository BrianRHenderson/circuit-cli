// circuit review: walks a judge's unreviewed cases in the terminal and saves the answers.
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { reviewCases, type ReviewIO } from '../case-review.js';
import { defaultCaseFile, readJudgeCaseLines, writeJudgeCaseLines } from '../judge-cases.js';

export interface ReviewCommand {
  judge?: string;
  /** The case file. Default `judges/<judge>/cases.jsonl`. */
  cases?: string;
  root?: string;
  io?: ReviewIO;
}

/** Reads answers line by line from stdin. The end of input counts as quit. */
function terminalIO(): ReviewIO & { close(): void } {
  const lines = createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
  return {
    async ask(question) {
      process.stdout.write(question);
      const next = await lines.next();
      return next.done ? 'q' : String(next.value);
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
    if (!lines.some((line) => !line.case.reviewed)) {
      io.print(lines.length ? `Every case in ${path} is reviewed.` : `No cases in ${path}.`);
      return;
    }
    const { lines: updated, summary } = await reviewCases(lines, io);
    await writeJudgeCaseLines(path, updated);
    io.print(
      `\nSaved ${path}: ${summary.accepted} accepted, ${summary.flipped} flipped, ${summary.deleted} deleted, ` +
        `${summary.remaining} still unreviewed.`,
    );
    return summary;
  } finally {
    terminal?.close();
  }
}
