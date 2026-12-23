import { describe, expect, it } from 'vitest';
import type { ExperimentVariable } from '../src/case-fingerprints.js';
import { parseReport } from '../src/report-reader.js';
import { renderComparison } from '../src/viewer-comparison.js';
import { escaping, refundCase, run, savedCase } from './support/saved-report.js';

const compare = (before: unknown[], after: unknown[], experiment: ExperimentVariable[] = []) =>
  renderComparison(['a.json', 'b.json'], parseReport(run(before)), parseReport(run(after)), experiment);
const texts = (page: string, pattern: RegExp) =>
  Array.from(page.matchAll(pattern), (match) => match[1]!.replace(/<[^>]*>/g, ''));
/** The rows of each test, by its name: the row's label and then its cells. */
const rowsOf = (page: string) =>
  Object.fromEntries(
    Array.from(page.matchAll(/<tbody>\s*<tr><td rowspan="\d">(.*?)<\/td>(.*?)<\/tbody>/gs), ([, name, rows]) => [
      /name of [\w-]+|plain/.exec(name!)![0],
      rows!
        .split('</tr>')
        .slice(0, -1)
        .map((row) => texts(row, /<t[hd][^>]*>(.*?)<\/t[hd]>/g)),
    ]),
  );
const trialsShown = (page: string) => texts(page, /<summary>(Trial .*?)<\/summary>/g);
/** Fixed numbers, because the measured times differ between runs. */
const withMetrics = (saved: Awaited<ReturnType<typeof refundCase>>, metrics: object) => ({
  ...saved,
  report: { ...saved.report, metrics: { executions: 1, ...metrics } },
});

describe('renderComparison', () => {
  it('shows a regression, the call that the agent added, and the same trial before', async () => {
    const page = compare([await refundCase({ refunds: [1, 1, 1] })], [await refundCase({ refunds: [1, 2, 2] })]);
    expect(page).toContain('<dd>-66.7 pp, from 100.0% to 33.3%.');
    expect(rowsOf(page)['name of refund']!.map((row) => row.slice(0, 3))).toEqual([
      ['Before', 'pass', '3 of 3 passed'],
      ['After', 'fail', '1 of 3 passed, 2 failed'],
      ['Change', '', '-66.7 pp'],
    ]);
    // Trial 1 passed on both sides, so it's only counted.
    expect(trialsShown(page)).toEqual(['Trial 2: pass before, fail after', 'Trial 3: pass before, fail after']);
    expect(texts(page, /<li>Difference: <code>(.*?)<\/code>/g)).toEqual([
      'operations.layer1.tool:issueRefund.count',
      'operations.layer1.tool:issueRefund.count',
    ]);
    expect(texts(page, /<summary>((?:Before|After): .*?)<\/summary>/g)).toEqual([
      'Before: pass',
      'After: fail',
      'Before: pass',
      'After: fail',
    ]);
  });

  it('looks at the last attempt of the trial with the same number', async () => {
    const [before, after] = [await refundCase({ refunds: [1, 1] }), await refundCase({ refunds: [1, 2] })];
    // The first trial never got an outcome, and the second was retried.
    before.report.trials.shift();
    const { attempts } = after.report.trials[1]!;
    attempts.unshift({ ...attempts[0]!, records: [] });
    const page = compare([before], [after]);
    expect(trialsShown(page)).toEqual(['Trial 2: pass before, fail after']);
    expect(page).toContain('<summary>Before: <b class="pass">pass</b></summary>');
    expect(page).toContain('tool:issueRefund.count');
    // Only the side that failed is open.
    expect(texts(page, /<details open><summary>((?:Before|After): .*?)<\/summary>/g)).toEqual(['After: fail']);
  });

  it('gives each test the same weight, and sums nothing up over another number of trials', async () => {
    const small = await refundCase({ id: 'small', refunds: [1] });
    const large = (refunds: number) => refundCase({ id: 'large', refunds: Array(9).fill(refunds) });
    expect(compare([small, await large(2)], [small, await large(1)])).toContain('<dd>+50.0 pp, from 50.0% to 100.0%.');

    const numbers = { median: 10, p95: 12, modelCalls: 2, toolCalls: 2, tokens: 5, cost: 0.1 };
    const before = withMetrics(small, { ...numbers, evaluator: { calls: 1, cost: 0.3 } });
    const later = { ...numbers, median: 7.5, p95: null, toolCalls: 0, tokens: null, partialTokens: 3 };
    const after = (refunds: number[]) =>
      refundCase({ id: 'small', refunds }).then((saved) =>
        withMetrics(saved, { ...later, cost: 0.3, evaluator: { calls: 1, cost: 0.1 } }),
      );
    const same = compare([before], [await after([1])]);
    expect(rowsOf(same)['name of small']!.map((row) => row.slice(3))).toEqual([
      ['10 ms', '12 ms', '2', '2', '5', '0.1', '0.3'],
      ['7.5 ms', '?', '2', '0', '3 (partial)', '0.3', '0.1'],
      ['-2.5 ms', '', '0', '-2', '', '+0.2', '-0.2'],
    ]);
    const unequal = compare([before], [await after([1, 1])]);
    expect(rowsOf(unequal)['name of small']!.at(-1)).toEqual([
      'Change',
      '',
      '0.0 pp',
      '-2.5 ms',
      '',
      '',
      '',
      '',
      '',
      '',
    ]);
    expect(unequal).toContain('1 test had another number of trials.');
    // As many were planned, but one never ran.
    const stopped = await after([1, 1]);
    stopped.report.trials.pop();
    const planned = withMetrics(await refundCase({ id: 'small', refunds: [1, 1] }), numbers);
    expect(
      rowsOf(compare([planned], [stopped]))
        ['name of small']!.at(-1)!
        .slice(2, 6),
    ).toEqual(['-50.0 pp', '-2.5 ms', '', '']);
  });

  it('gives the numbers and the reason of a test that cannot be compared, and says how it could be', async () => {
    const before = [await refundCase({ refunds: [1] }), await refundCase({ id: 'other', refunds: [1] })];
    const after = [
      await refundCase({ refunds: [2], promptHash: 'v2' }),
      await refundCase({ id: 'other', refunds: [2], promptHash: 'v2', input: 'ORD-2' }),
    ];
    const page = compare(before, after);
    expect(page).toContain('<dd>No comparable tests</dd>');
    expect(page).toContain('Not comparable: promptHash changed<');
    expect(page).toContain('Not comparable: input changed, promptHash changed<');
    expect(page).toContain('different only in promptHash: 1 pair. If');
    expect(page).toContain('<code>--experiment promptHash</code>');
    expect(rowsOf(page)['name of refund']!.map((row) => row.slice(0, 3))).toEqual([
      ['Before', 'pass', '1 of 1 passed'],
      ['After', 'fail', '0 of 1 passed, 1 failed'],
    ]);
    expect(trialsShown(page)).toEqual([]);

    const same = await refundCase({ id: 'same', refunds: [1] });
    const edited = { ...same, report: { ...same.report, configHash: 'other' } };
    const mixed = compare([...before, same], [...after, edited], ['seed']);
    expect(mixed).toContain('different only in promptHash: 1 pair. If');
    expect(mixed).toContain('<code>--experiment seed,promptHash</code>');
    expect(mixed).toContain('<li>config changed in 1 test</li>');
    expect(mixed).toContain('Comparable<br>Also changed: config');

    const declared = compare(before, after, ['promptHash']);
    expect(declared).toContain('<dd>-100.0 pp, from 100.0% to 0.0%.');
    expect(declared).toContain('Part of the experiment: promptHash');
    expect(declared).not.toContain('--experiment');
    expect(trialsShown(declared)).toEqual(['Trial 1: pass before, fail after']);
  });

  it('keeps tests apart that only one report has, or that share an ID', async () => {
    const twin = await refundCase({ id: 'twin', refunds: [2] });
    const page = compare(
      [await refundCase({ id: 'old', refunds: [2] }), { ...twin, name: 'name of first' }],
      [await refundCase({ id: 'new', refunds: [2] }), twin, { ...twin, name: 'name of copy' }],
    );
    expect(page).toContain('<dd>0 tests, 3 uncertain, 1 added, 1 removed</dd>');
    const labels = Object.entries(rowsOf(page)).map(([name, rows]) => [name, rows.map(([label]) => label).join()]);
    expect(labels).toEqual([
      ['name of old', 'Before'],
      ['name of first', 'Before'],
      ['name of new', 'After'],
      ['name of twin', 'After'],
      ['name of copy', 'After'],
    ]);
    expect(page.match(/Not known to be comparable: id duplicate/g)).toHaveLength(3);
    expect(trialsShown(page)).toEqual([]);
  });

  it('shows failures of both sides, and never a trial that a report does not have', async () => {
    const failed = compare([await refundCase({ refunds: [2] })], [await refundCase({ refunds: [2, 1, 2] })]);
    expect(trialsShown(failed)).toEqual(['Trial 1: fail before, fail after', 'Trial 3: none before, fail after']);
    expect(failed).toContain('The traces show no difference.');
    expect(failed).toContain('<p>Before: the report has no trial 3.</p>');
    const passed = [await refundCase({ refunds: [1, 1] })];
    expect(trialsShown(compare(passed, passed))).toEqual([]);
  });

  it('compares traces only with one agent run on each side', async () => {
    const runs = [await refundCase({ refunds: [2], runs: 2 })];
    const page = compare(runs, runs);
    expect(trialsShown(page)).toEqual(['Trial 1: fail before, fail after']);
    expect(page).toContain("The traces aren't compared");
    expect(page).not.toContain('Difference: ');
  });

  it('has the result, errors and unexplained exit code of each report', async () => {
    const cases = [await refundCase({ refunds: [1] })];
    const page = renderComparison(
      ['a.json', 'b.json'],
      parseReport(run(cases, { exitCode: 0, startedAt: '2026-12-23T04:30:05.602Z' })),
      parseReport(run(cases, { exitCode: 2, errors: [] })),
      [],
    );
    expect(texts(page, /<td>(.*?)<\/td>/g).slice(1, 5)).toEqual([
      'passed, exit code 0',
      'error, exit code 2',
      '2026-12-23 04:30:05 UTC',
      'unknown',
    ]);
    expect(page).toContain('explain exit code 2 of b.json.');
    const broken = parseReport(run(cases, { exitCode: 2, errors: ['No access'] }));
    expect(renderComparison(['a.json', 'b.json'], broken, parseReport(run(cases, { exitCode: 0 })), [])).toContain(
      '<h2>Errors outside the tests of a.json</h2><ul><li class="text">No access</li></ul>',
    );
  });

  it('shows text from both reports as text', async () => {
    const { left, plain, times } = await escaping(async (text) => {
      const [before, after] = [await savedCase(['bad'], text), await savedCase(['bad'], text)];
      // The compared values differ, so both are on the page.
      const [report, later] = [run([before], { errors: [text] }), run([after], { errors: [text] })];
      const record = later.cases[0].report.trials[0].attempts[0].records[0];
      for (const event of record.events) if (event.type === 'tool.succeeded') event.result = { reply: text + text };
      return renderComparison([text, text], parseReport(report), parseReport(later), []).replace(
        /[+-]?[\d.]+ ms/g,
        'n ms',
      );
    });
    expect(left).toBe(plain);
    expect(plain).toContain('Difference: ');
    expect(times).toBeGreaterThan(20);
  });
});
