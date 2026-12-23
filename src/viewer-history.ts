// Renders the runs of a folder as one HTML page, in the order of their start times. A line joins two points only
// when `pairReports` matched the case in both runs. There is no line for the whole suite, because its tests change.
import { pairReports, type CasePair, type ExperimentVariable, type PairSummary } from './report-pairing.js';
import type { SavedCase, SavedReport } from './report-reader.js';
import { changeOf, changeText, experimentNotes, pairText, passRate, points } from './viewer-comparison.js';
import {
  badge,
  caseCells,
  cost,
  countsText,
  judgeCost,
  legend,
  markup,
  measured,
  measures,
  median,
  page,
  resultText,
  startText,
  table,
  testsText,
  totalCounts,
  type Markup,
  type Measure,
  type Part,
} from './viewer.js';

type Pairing = { summary: PairSummary; pairs: ReadonlyMap<string, Pick<CasePair, 'status' | 'reasons' | 'noted'>> };

/** One run of a history. */
interface HistoryRun {
  file: string;
  /** Without its trials, so that a long history fits in memory. */
  run: SavedReport;
  /** Compared with the run before it, or why it isn't. */
  change: Pairing | string;
}

/**
 * Reads the reports twice, because only their start times say which two follow each other. At most two full
 * reports are in memory. `load` reads one of the files.
 */
export async function readHistory(
  files: readonly string[],
  load: (file: string) => Promise<SavedReport>,
  experiment: readonly ExperimentVariable[],
): Promise<HistoryRun[]> {
  const found: { file: string; time: number }[] = [];
  // Runs without a time come last.
  const timeOf = ({ startedAt }: SavedReport) => (startedAt === undefined ? Infinity : Date.parse(startedAt));
  for (const file of files) found.push({ file, time: timeOf(await load(file)) });
  found.sort((a, b) => (a.time === b.time ? 0 : a.time - b.time));
  const history: HistoryRun[] = [];
  let previous: SavedReport | undefined;
  for (const { file, time } of found) {
    const report = await load(file);
    // A run that ended in the meantime can replace a report.
    if (timeOf(report) !== time) throw Error(file + ' changed while the reports were read. Try again.');
    const dated = time !== Infinity;
    const tied = dated && found.filter((other) => other.time === time).length > 1;
    let change: Pairing | string;
    if (!dated) change = 'No start time';
    else if (tied) change = 'Another run started at the same time';
    else if (!previous) change = history.length ? 'The run before it is not known' : 'First run';
    else {
      const { summary, pairs } = pairReports(previous, report, { experiment });
      const outcomes = pairs.map(({ id, status, reasons, noted }) => [id, { status, reasons, noted }] as const);
      change = { summary, pairs: new Map(outcomes) };
    }
    previous = dated && !tied ? report : undefined;
    history.push({ file, run: { ...report, cases: report.cases.map((item) => ({ ...item, trials: [] })) }, change });
  }
  return history;
}

/** A test in one run. */
interface Entry {
  item: SavedCase;
  /** The same test in the run before, when the two can be compared. */
  before?: SavedCase;
  change: string;
}

/** Every test of the history, with an entry for each run that has it. */
function testsOf(history: readonly HistoryRun[]): (Entry | undefined)[][] {
  const tests = new Map<string, (Entry | undefined)[]>();
  for (const [index, { run, change }] of history.entries()) {
    const seen = new Map<string, number>();
    for (const item of run.cases) {
      // Two cases of a run can have one ID. Such cases are never compared, but each has its numbers.
      const count = (seen.get(item.id) ?? 0) + 1;
      seen.set(item.id, count);
      const key = JSON.stringify([item.id, count]);
      const entries = tests.get(key) ?? Array<undefined>(history.length).fill(undefined);
      tests.set(key, entries);
      const pair = typeof change === 'string' ? undefined : change.pairs.get(item.id);
      const before = pair?.status === 'matched' ? entries[index - 1]?.item : undefined;
      const text = before ? points(passRate(item) - passRate(before)) : pair ? pairText(pair) : String(change);
      const noted = pair?.noted.length ? '. Also changed: ' + pair.noted.join(', ') : '';
      entries[index] = { item, before, change: text + noted };
    }
  }
  return [...tests.values()];
}

/** What a chart shows. */
interface Series {
  label: string;
  value(item: SavedCase): number | null | undefined;
  text(item: SavedCase): string;
  /** Whether the value can be compared with the one before. */
  joins(before: SavedCase, item: SavedCase): boolean;
  /** The top of the chart, when it isn't the highest value. */
  top?: number;
}
const measureSeries = (measure: Measure): Series => ({
  label: measure.label,
  value: ({ metrics = {} }) => measure.value(metrics),
  text: ({ metrics }) => measured(measure, metrics),
  joins: (before, item) => changeOf(measure, before, item) !== undefined,
});
const charts: readonly Series[] = [
  {
    label: 'Pass rate',
    value: (item) => (item.counts.planned ? passRate(item) : undefined),
    text: (item) => (item.counts.planned ? (100 * passRate(item)).toFixed(1) + '%' : '-'),
    joins: () => true,
    top: 1,
  },
  ...[median, cost, judgeCost].map(measureSeries),
];

/** A chart from 0 to the highest value, with one step for each run. Hovering a point names its run. */
function chart(series: Series, history: readonly HistoryRun[], entries: readonly (Entry | undefined)[]): Part {
  const values = entries.map((entry) => entry && series.value(entry.item));
  const known = values.filter((value) => value != null);
  if (!known.length) return undefined;
  const [height, margin] = [72, 8];
  const step = Math.max(10, 204 / Math.max(1, history.length - 1));
  const top = (series.top ?? Math.max(...known)) || 1;
  const x = (index: number) => Math.round(margin + index * step);
  const y = (value: number) => Math.round(height - margin - (value / top) * (height - 2 * margin));
  const width = x(Math.max(1, history.length - 1)) + margin;
  const at = (index: number) => `${x(index)} ${y(values[index]!)}`;
  const lines = entries.flatMap((entry, index) =>
    entry?.before && series.joins(entry.before, entry.item) ? [`M${at(index - 1)}L${at(index)}`] : [],
  );
  const last = entries.at(-1);
  const latest = last ? series.text(last.item) : '-';
  return markup`<figure><figcaption>${series.label}, latest ${latest}</figcaption>
<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${series.label} of ${known.length} runs, latest ${latest}">
<path class="axis" d="M0 ${y(0)}H${width}"/><path class="line" d="${lines.join('')}"/>
${values.map((value, index) => (value != null ? markup`<circle cx="${x(index)}" cy="${y(value)}" r="4"><title>${history[index]!.file}: ${series.text(entries[index]!.item)}</title></circle>` : undefined))}
</svg></figure>
`;
}

function renderTest(history: readonly HistoryRun[], entries: readonly (Entry | undefined)[]): Markup {
  // A run without a start time has no place on the axis. It's usually an old one, although it comes last.
  const dated = history.filter(({ run }) => run.startedAt !== undefined);
  const datedEntries = entries.slice(0, dated.length);
  const last = (list: typeof entries) => list.filter((entry) => entry !== undefined).at(-1);
  const latest = (last(datedEntries) ?? last(entries))!.item;
  const rows = entries.map((entry, index) => {
    const cells = entry
      ? markup`<td>${entry.change}</td>${caseCells(entry.item)}`
      : markup`<td colspan="${3 + measures.length}">Not in this report</td>`;
    return markup`<tr><td>${history[index]!.file}</td>${cells}</tr>
`;
  });
  return markup`<section class="case">
<h3>${badge(latest.verdict)} ${latest.name}</h3>
<p class="muted">${latest.location}</p>
<div class="charts">${charts.map((series) => chart(series, dated, datedEntries))}</div>
<details><summary>Numbers of every run</summary>
${table(
  'Runs of ' + latest.name,
  ['Report', 'Change in pass rate', 'Verdict', 'Trials'],
  markup`<tbody>
${rows}</tbody>`,
)}</details></section>
`;
}

/** The runs of a folder. `name` is the folder's. */
export function renderHistory(
  name: string,
  history: readonly HistoryRun[],
  experiment: readonly ExperimentVariable[],
): string {
  const tests = testsOf(history);
  const changes = history.map(({ change }) => change).filter((change) => typeof change !== 'string');
  const undated = history.some(({ run }) => run.startedAt === undefined);
  return page('Circuit history: ' + name, [
    markup`<h2>Runs</h2>
<div class="scroll" role="region" aria-label="Runs" tabindex="0"><table>
<thead><tr>${['Report', 'Started', 'Result', 'Tests', 'Trials', 'Since the run before'].map((text) => markup`<th scope="col">${text}</th>`)}</tr></thead>
<tbody>
${history.map(
  ({
    file,
    run,
    change,
  }) => markup`<tr>${[file, startText(run), resultText(run), testsText(run), countsText(totalCounts(run.cases)), typeof change === 'string' ? change : changeText(change.summary)].map((text) => markup`<td class="wide">${text}</td>`)}</tr>
`,
)}</tbody>
</table></div>`,
    undated
      ? markup`<p>Reports from before Circuit 0.50.0 have no start time. They come last, and are not in the charts.</p>`
      : undefined,
    experimentNotes(
      changes.flatMap(({ pairs }) => [...pairs.values()]),
      experiment,
    ),
    markup`<p class="muted">For the evidence of one run, write a page of its report. For two, name both files.</p>`,
    tests.length
      ? markup`<h2>Tests</h2>
<p>A line joins two runs when the test can be compared and both have the number. Each chart starts at 0.</p>
${legend}${tests.map((entries) => renderTest(history, entries))}`
      : undefined,
  ]);
}
