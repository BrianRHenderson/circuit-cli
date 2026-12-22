// Notices live test files that ran at the same time, so their latency may include queueing.
import type { RunReport } from './report.js';

/**
 * The test files whose live executions overlapped in time with a live execution from another file.
 * Two executions overlap when one starts before the other finishes; touching ends don't count.
 * Live trials of one test running together are the test's own `concurrency`, so they don't count.
 */
export function overlappingLiveFiles(run: RunReport): string[] {
  const spans = run.cases
    .flatMap((c) => {
      const file = c.location.replace(/:\d+$/, '');
      return (c.report?.trials ?? []).flatMap((t) =>
        t.attempts.flatMap((a) =>
          a.records
            .filter((r) => r.mode === 'live')
            .map((r) => ({ file, start: Date.parse(r.startedAt), end: Date.parse(r.finishedAt) })),
        ),
      );
    })
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end))
    .sort((a, b) => a.start - b.start);
  const files = new Set<string>();
  let open: typeof spans = [];
  for (const span of spans) {
    open = open.filter((o) => o.end > span.start);
    for (const other of open)
      if (other.file !== span.file) {
        files.add(other.file);
        files.add(span.file);
      }
    open.push(span);
  }
  return [...files];
}

/** True when the Vitest arguments passed through already limit how many files run at once. */
export function limitsFileParallelism(args: readonly string[]) {
  return args.some(
    (arg, i) =>
      arg === '--no-file-parallelism' ||
      /^--file-?parallelism=false$/i.test(arg) ||
      /^--max-?workers=1$/i.test(arg) ||
      (/^--max-?workers$/i.test(arg) && args[i + 1] === '1'),
  );
}

/** The note for the terminal report, or undefined when no live files overlapped. */
export function liveOverlapNote(run: RunReport, { saving, compared }: { saving?: boolean; compared?: boolean } = {}): string | undefined {
  const files = overlappingLiveFiles(run).length;
  if (!files) return undefined;
  return (
    'Note: live tests in ' + files + ' files ran at the same time. If they share one local model or a ' +
    'rate-limited provider, their latency may include time spent queueing. Set fileConcurrency: 1 to run ' +
    'files one at a time, or set any value to hide this note.' +
    (compared ? '\nThe current run may differ in concurrency from the reference baseline.' : '') +
    (saving ? '\nA baseline saved from this run includes this overlap.' : '')
  );
}
