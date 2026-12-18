import { describe, expect, test } from 'vitest';
import { limitsFileParallelism, liveOverlapNote, overlappingLiveFiles } from '../src/live-overlap.js';
import type { RunReport } from '../src/report.js';

type Span = [file: string, mode: 'live' | 'mock', start: number, end: number];
/** A run report holding one execution per span, with times in seconds after a fixed start. */
function run(...spans: Span[]): RunReport {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 17, 12, 0, s)).toISOString();
  return {
    version: 1,
    errors: [],
    exitCode: 0,
    cases: spans.map(([file, mode, start, end], i) => ({
      location: file + ':' + (i + 1),
      report: { trials: [{ attempts: [{ records: [{ mode, startedAt: at(start), finishedAt: at(end) }] }] }] },
    })),
  } as unknown as RunReport;
}

describe('overlappingLiveFiles', () => {
  test('finds live executions from different files that overlapped', () => {
    expect(overlappingLiveFiles(run(['a.ts', 'live', 0, 5], ['b.ts', 'live', 3, 8], ['c.ts', 'live', 9, 10]))).toEqual(['a.ts', 'b.ts']);
  });
  test('ignores touching ends, one file and mock runs', () => {
    expect(overlappingLiveFiles(run(['a.ts', 'live', 0, 5], ['b.ts', 'live', 5, 8]))).toEqual([]);
    expect(overlappingLiveFiles(run(['a.ts', 'live', 0, 5], ['a.ts', 'live', 1, 4]))).toEqual([]);
    expect(overlappingLiveFiles(run(['a.ts', 'mock', 0, 5], ['b.ts', 'mock', 1, 4]))).toEqual([]);
    expect(overlappingLiveFiles(run(['a.ts', 'live', 0, 5], ['b.ts', 'mock', 1, 4]))).toEqual([]);
  });
});

describe('liveOverlapNote', () => {
  test('names the file count and adds a line for baselines', () => {
    const overlap = run(['a.ts', 'live', 0, 5], ['b.ts', 'live', 1, 4]);
    expect(liveOverlapNote(overlap, false)).toMatch(/^Note: live tests in 2 files ran at the same time\..*Set fileConcurrency: 1/);
    expect(liveOverlapNote(overlap, true)).toMatch(/\nLatency in this baseline includes that overlap\.$/);
    expect(liveOverlapNote(run(['a.ts', 'live', 0, 5]), false)).toBeUndefined();
  });
});

test.each([
  [['--no-file-parallelism'], true],
  [['--fileParallelism=false'], true],
  [['--maxWorkers=1'], true],
  [['--max-workers', '1'], true],
  [['--maxWorkers=4'], false],
  [['-t', 'smoke'], false],
])('limitsFileParallelism(%j) is %s', (args, expected) => {
  expect(limitsFileParallelism(args)).toBe(expected);
});
