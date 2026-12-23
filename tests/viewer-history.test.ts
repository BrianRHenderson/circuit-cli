import { describe, expect, it } from 'vitest';
import type { ExperimentVariable } from '../src/case-fingerprints.js';
import { parseReport } from '../src/report-reader.js';
import { readHistory, renderHistory } from '../src/viewer-history.js';
import { escaping, refundCase, run, savedCase, texts } from './support/saved-report.js';

type Case = Awaited<ReturnType<typeof refundCase>>;
/** A page of reports by file name. `day` is the day in December on which each started. */
async function history(
  reports: Record<string, { day?: number; cases: unknown[] }>,
  experiment: ExperimentVariable[] = [],
) {
  const load = async (file: string) => {
    const { day, cases } = reports[file]!;
    return parseReport(run(cases, day === undefined ? {} : { startedAt: new Date(Date.UTC(2026, 11, day)) }));
  };
  return renderHistory('reports', await readHistory(Object.keys(reports), load, experiment), experiment);
}
/** The rows of the runs, and those of each test. */
const tables = (page: string) =>
  texts(page.replaceAll('</td>', '|</td>'), /<tbody>(.*?)<\/tbody>/gs).map((rows) =>
    rows
      .trim()
      .split('\n')
      .map((row) => row.split('|').slice(0, -1)),
  );
/** Each chart of the page: how many points and lines it has. */
const charts = (page: string) =>
  Object.fromEntries(
    Array.from(
      page.matchAll(/<figcaption>(.*?), latest (.*?)<\/figcaption>(.*?)<\/svg>/gs),
      ([, label, latest, svg]) => [
        label!,
        { latest, points: svg!.split('<circle').length - 1, lines: svg!.split(/M\d+ \d+L/).length - 1 },
      ],
    ),
  );
const withMetrics = (saved: Case, metrics: object) => ({
  ...saved,
  report: { ...saved.report, metrics: { executions: 1, ...metrics } },
});

describe('renderHistory', () => {
  it('orders runs by their start, and compares each with the one before', async () => {
    const [good, bad] = [await refundCase({ refunds: [1, 1] }), await refundCase({ refunds: [1, 2] })];
    const page = await history({
      'a.json': { day: 3, cases: [good] },
      'b.json': { day: 1, cases: [good] },
      'c.json': { day: 2, cases: [bad] },
    });
    expect(tables(page)[0]!.map((row) => [row[0], row[1], row[5]])).toEqual([
      ['b.json', '2026-12-01 00:00:00 UTC', 'First run'],
      ['c.json', '2026-12-02 00:00:00 UTC', '-50.0 pp, 1 of 1 test comparable'],
      ['a.json', '2026-12-03 00:00:00 UTC', '+50.0 pp, 1 of 1 test comparable'],
    ]);
    expect(tables(page)[1]!.map((row) => row.slice(0, 4))).toEqual([
      ['b.json', 'First run', 'pass', '2 of 2 passed'],
      ['c.json', '-50.0 pp', 'fail', '1 of 2 passed, 1 failed'],
      ['a.json', '+50.0 pp', 'pass', '2 of 2 passed'],
    ]);
    expect(charts(page)['Pass rate']).toEqual({ latest: '100.0%', points: 3, lines: 2 });
    expect(page).toContain('<title>c.json: 50.0%</title>');
    // The evidence is in the page of one report.
    expect(page).not.toContain('issueRefund');
  });

  it('joins no points across a run that cannot be compared', async () => {
    const [same, other] = [await refundCase({ refunds: [1] }), await refundCase({ refunds: [1], promptHash: 'v2' })];
    const reports = {
      'a.json': { day: 1, cases: [same] },
      'b.json': { day: 2, cases: [other] },
      'c.json': { day: 3, cases: [same] },
    };
    const page = await history(reports);
    expect(charts(page)['Pass rate']).toMatchObject({ points: 3, lines: 0 });
    expect(tables(page)[1]![1]![1]).toBe('Not comparable: promptHash changed');
    expect(page).toContain('<code>--experiment promptHash</code>');
    expect(charts(await history(reports, ['promptHash']))['Pass rate']).toMatchObject({ points: 3, lines: 2 });
  });

  it('names what else changed, and still joins the runs', async () => {
    const saved = await refundCase({ refunds: [1] });
    const edited = { ...saved, report: { ...saved.report, configHash: 'edited' } };
    const page = await history({ 'a.json': { day: 1, cases: [saved] }, 'b.json': { day: 2, cases: [edited] } });
    expect(tables(page)[1]!.map((row) => row[1])).toEqual(['First run', '0.0 pp. Also changed: config']);
    expect(charts(page)['Pass rate']).toMatchObject({ points: 2, lines: 1 });
  });

  it('joins no points across a run without the test, or over an unknown time or order', async () => {
    const saved = await refundCase({ refunds: [1] });
    const cases = [saved];
    const page = await history({
      'a.json': { day: 1, cases },
      'b.json': { day: 2, cases: [] },
      'c.json': { day: 3, cases },
      'd.json': { day: 4, cases },
      'e.json': { day: 5, cases },
      'f.json': { day: 5, cases },
      'g.json': { day: 6, cases },
      'h.json': { cases },
    });
    expect(tables(page)[0]!.map((row) => row[5])).toEqual([
      'First run',
      '0 of 1 test comparable',
      '0 of 1 test comparable',
      '0.0 pp, 1 of 1 test comparable',
      'Another run started at the same time',
      'Another run started at the same time',
      'The run before it is not known',
      'No start time',
    ]);
    expect(tables(page)[1]![1]).toEqual(['b.json', 'Not in this report']);
    // Only c and d are neighbors. h has no place on the axis.
    expect(charts(page)['Pass rate']).toMatchObject({ points: 6, lines: 1 });
    expect(page).toContain('They come last, and are not in the charts.');
  });

  it('joins a number only when both runs have it, and a sum only over as many trials', async () => {
    const [one, two] = [await refundCase({ refunds: [1] }), await refundCase({ refunds: [1, 1] })];
    const metrics = { median: 10, cost: 0.1, evaluator: { calls: 1, cost: null } };
    const page = await history({
      'a.json': { day: 1, cases: [withMetrics(one, metrics)] },
      'b.json': { day: 2, cases: [withMetrics(one, { ...metrics, cost: 0.3 })] },
      'c.json': { day: 3, cases: [withMetrics(two, metrics)] },
      'd.json': { day: 4, cases: [withMetrics(two, { ...metrics, median: null, cost: 0 })] },
    });
    expect(charts(page)).toEqual({
      'Pass rate': { latest: '100.0%', points: 4, lines: 3 },
      Median: { latest: '?', points: 3, lines: 2 },
      Cost: { latest: '0', points: 4, lines: 2 },
    });
  });

  it('draws the only run as a point without a line', async () => {
    const page = await history({ 'a.json': { day: 1, cases: [await refundCase({ refunds: [1] })] } });
    expect(charts(page)['Pass rate']).toEqual({ latest: '100.0%', points: 1, lines: 0 });
    expect(page).toContain('<circle cx="8" cy="8" r="4"><title>a.json: 100.0%</title>');
  });

  it('takes the heading of a test from its last run with a start time, if it has one', async () => {
    const [good, bad] = [await refundCase({ refunds: [1] }), await refundCase({ refunds: [2] })];
    const heading = async (reports: Parameters<typeof history>[0]) => texts(await history(reports), /<h3>(.*?)<\/h3>/g);
    const reports = { 'a.json': { day: 1, cases: [bad] }, 'b.json': { day: 2, cases: [good] } };
    expect(await heading({ ...reports, 'old.json': { cases: [bad] } })).toEqual(['pass name of refund']);
    expect(await heading({ 'old.json': { cases: [bad] } })).toEqual(['fail name of refund']);
  });

  it('keeps two tests with one ID apart, and joins neither', async () => {
    const twin = await refundCase({ refunds: [1] });
    const cases = [twin, { ...twin, name: 'name of copy' }];
    const page = await history({ 'a.json': { day: 1, cases }, 'b.json': { day: 2, cases } });
    expect(texts(page, /<h3>(.*?)<\/h3>/g)).toEqual(['pass name of refund', 'pass name of copy']);
    expect(page.match(/<circle/g)).toHaveLength(8);
    expect(page).not.toMatch(/M\d+ \d+L/);
  });

  it('has no latest number for a test that the last run lacks', async () => {
    const page = await history({
      'a.json': { day: 1, cases: [await refundCase({ refunds: [1, 2] })] },
      'b.json': { day: 2, cases: [] },
    });
    // A chart of pass rates always goes up to 100%, so this is half of the way.
    expect(page).toContain('cy="36" r="4"><title>a.json: 50.0%</title>');
    expect(charts(page)['Pass rate']).toEqual({ latest: '-', points: 1, lines: 0 });
  });

  it('stops when a report gets another start time while the reports are read', async () => {
    // Read twice, a.json starts before b.json the first time and after it the second time.
    const times: Record<string, string[]> = { 'a.json': ['10', '12'], 'b.json': ['11', '11'] };
    const load = async (file: string) =>
      parseReport(run([], { startedAt: `2026-12-23T${times[file]!.shift()}:00:00Z` }));
    await expect(readHistory(['a.json', 'b.json'], load, [])).rejects.toThrow('a.json changed while the reports were');
  });

  it('keeps no trials of the runs that it has read', async () => {
    const saved = parseReport(run([await refundCase({ refunds: [1] })]));
    const runs = await readHistory(['a.json', 'b.json'], async () => saved, []);
    expect(runs.map(({ run }) => run.cases.map(({ trials }) => trials))).toEqual([[[]], [[]]]);
  });

  it('shows text from the reports as text', async () => {
    const { left, plain } = await escaping(async (text) => {
      const saved = parseReport(run([await savedCase(['bad'], text)], { startedAt: '2026-12-23T04:30:05.602Z' }));
      const later = { ...saved, startedAt: '2026-12-24T04:30:05.602Z' };
      const runs = await readHistory([text, text + text], async (file) => (file === text ? saved : later), []);
      return renderHistory(text, runs, []).replace(/[\d.]+ ms/g, 'n ms');
    });
    expect(left).toBe(plain);
    expect(plain).toContain('<title>plain: 0.0%</title>');
  });
});
