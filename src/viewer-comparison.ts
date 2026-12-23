// Renders two saved reports as one HTML page. `pairReports` decides what can be compared. Only a matched pair has
// changes and details. The other tests have their numbers and the reason.
import {
  experimentVariables,
  pairReports,
  type CasePair,
  type ExperimentVariable,
  type PairSummary,
  type ReportPairing,
} from './report-pairing.js';
import type { SavedCase, SavedReport, SavedTrial } from './report-reader.js';
import { plural, readable } from './report-terminal.js';
import { compareTraces, type TraceFinding } from './trace-diff.js';
import {
  badge,
  caseCells,
  caseNotes,
  countsText,
  failedTrials,
  foldable,
  hasDetail,
  json,
  labeled,
  legend,
  linked,
  markup,
  measures,
  numberCells,
  page,
  renderAttempt,
  resultText,
  runNotes,
  startText,
  table,
  testsText,
  totalCounts,
  type Markup,
  type Measure,
  type Part,
} from './viewer.js';

const signed = (value: number, text: string) => (value > 0 ? '+' : '') + text;
/** A change in pass rate, in percentage points. */
export const points = (change: number) => signed(change, (100 * change).toFixed(1) + ' pp');
export const passRate = ({ counts }: SavedCase) => counts.passed / counts.planned;

/**
 * How a number changed between the cases of a matched pair. Undefined when a side doesn't have it, and for a sum
 * over another number of trials.
 */
export function changeOf({ value, total }: Measure, before: SavedCase, after: SavedCase): number | undefined {
  const ran = ({ counts }: SavedCase) => counts.planned - counts.missing;
  if (total && ran(before) !== ran(after)) return undefined;
  const [left, right] = [value(before.metrics ?? {}), value(after.metrics ?? {})];
  return left == null || right == null ? undefined : right - left;
}

type Status = Pick<CasePair, 'status' | 'reasons'>;
const statusText = {
  matched: 'Comparable',
  changed: 'Not comparable',
  uncertain: 'Not known to be comparable',
  added: 'Not in the earlier report',
  removed: 'Not in the later report',
};
export const pairText = ({ status, reasons }: Status) =>
  statusText[status] +
  (reasons.length ? ': ' + reasons.map(({ field, problem }) => `${field} ${problem}`).join(', ') : '');

export function changeText({ cases, passRateChange }: PairSummary): string {
  const all = Object.values(cases).reduce((sum, count) => sum + count, 0);
  const comparable = `${cases.matched} of ${plural(all, 'test')} comparable`;
  return passRateChange === null ? comparable : `${points(passRateChange)}, ${comparable}`;
}

/** Says which experiment is declared, and which one would make more pairs comparable. */
export function experimentNotes(pairs: readonly Status[], experiment: readonly ExperimentVariable[]): Part {
  const declarable = (field: string) => (experimentVariables as readonly string[]).includes(field);
  const excluded = pairs
    .filter(({ status }) => status === 'changed')
    .map(({ reasons }) => reasons.map(({ field }) => field))
    .filter((fields) => fields.every(declarable));
  const fields = [...new Set(excluded.flat())];
  return [
    experiment.length ? markup`<p>Changed on purpose: ${experiment.join(', ')}.</p>` : undefined,
    fields.length
      ? markup`<p>Not compared, but different only in ${fields.join(', ')}: ${plural(excluded.length, 'pair')}. If you changed that on purpose, add <code>--experiment ${[...experiment, ...fields].join(',')}</code>.</p>`
      : undefined,
  ];
}

function runTable(names: readonly [string, string], before: SavedReport, after: SavedReport): Markup {
  const row = (label: string, text: (run: SavedReport) => string) =>
    markup`<tr><th scope="row">${label}</th><td>${text(before)}</td><td>${text(after)}</td></tr>
`;
  return markup`<h2>Runs</h2>
<div class="scroll"><table>
<thead><tr><td></td><th scope="col">Before: ${names[0]}</th><th scope="col">After: ${names[1]}</th></tr></thead>
<tbody>
${row('Result', resultText)}${row('Started', startText)}${row('Tests', testsText)}${row('Trials', (run) => countsText(totalCounts(run.cases)))}</tbody>
</table></div>
`;
}

/** What changed around the tests, which can explain a result. */
function conditionLines(conditions: ReportPairing['conditions']): Part[] {
  const short = (value = '') => value.replace(/^[a-f0-9]{16,}/, (hash) => hash.slice(0, 12));
  return Object.entries(conditions).map(([name, { before, after, changed, unknown }]) => [
    changed.length
      ? markup`<li>${name} changed in ${plural(changed.length, 'test')}${before.length === 1 && after.length === 1 ? `, from ${short(before[0])} to ${short(after[0])}` : ''}</li>`
      : undefined,
    unknown.length ? markup`<li>${name} can't be confirmed in ${plural(unknown.length, 'test')}</li>` : undefined,
  ]);
}

function pairingSummary({ summary, conditions }: ReportPairing): Part {
  const { cases, before, after, passRateChange, unequalTrials } = summary;
  const percent = (rate: number | null) => (100 * rate!).toFixed(1) + '%';
  const others = (['changed', 'uncertain', 'added', 'removed'] as const).filter((status) => cases[status]);
  return markup`<h2>Comparison</h2>
<dl>
<dt>Pass rate</dt><dd>${passRateChange === null ? 'No comparable tests' : `${points(passRateChange)}, from ${percent(before.passRate)} to ${percent(after.passRate)}. The mean of the comparable tests.`}</dd>
<dt>Comparable</dt><dd>${plural(cases.matched, 'test')}${others.map((status) => `, ${cases[status]} ${status}`)}</dd>
${cases.matched ? markup`<dt>Their trials</dt><dd>Before: ${countsText(before.trials)}. After: ${countsText(after.trials)}.${unequalTrials ? ` ${plural(unequalTrials, 'test')} had another number of trials.` : ''}</dd>` : undefined}
</dl>
<ul>${conditionLines(conditions)}</ul>
`;
}

function pairNotes(pair: CasePair): Part {
  const list = (label: string, fields: readonly string[]) =>
    fields.length ? markup`<br>${label}: ${fields.join(', ')}` : undefined;
  return [
    pairText(pair),
    list('Part of the experiment', pair.allowed),
    list('Also changed', pair.noted),
    pair.unverified.length
      ? foldable(false, plural(pair.unverified.length, 'field') + " can't be confirmed", pair.unverified.join(', '))
      : undefined,
  ];
}

const pairHasDetail = ({ status, before, after }: CasePair) =>
  status === 'matched' && (hasDetail(before!) || hasDetail(after!));

function changeRow(before: SavedCase, after: SavedCase): Markup {
  const changes = measures.map((measure) => {
    const change = changeOf(measure, before, after);
    return change === undefined ? '' : signed(change, readable(change) + (measure.unit ?? ''));
  });
  return markup`<th scope="row">Change</th><td></td><td>${points(passRate(after) - passRate(before))}</td>${numberCells(changes)}`;
}

function pairRows(pair: CasePair, index: number): Markup {
  const { before, after } = pair;
  const rows = [
    before && markup`<th scope="row">Before</th>${caseCells(before)}`,
    after && markup`<th scope="row">After</th>${caseCells(after)}`,
    pair.status === 'matched' ? changeRow(before!, after!) : undefined,
  ].filter((row) => row !== undefined);
  const name = markup`<td rowspan="${rows.length}">${linked(pair.name, index, pairHasDetail(pair))}<div class="muted small">${pairNotes(pair)}</div></td>`;
  return markup`<tbody>
${rows.map(
  (row, place) => markup`<tr>${place ? undefined : name}${row}</tr>
`,
)}</tbody>
`;
}

const traceVerdict = {
  pass: 'The traces show no difference.',
  fail: 'The traces differ.',
  inconclusive: "The reports can't show whether the traces are equal.",
};

function traceFinding({ kind, path, left, right, reason }: TraceFinding): Markup {
  const what = markup`${{ difference: 'Difference', unknown: 'Unknown', note: 'Note' }[kind]}: <code>${path}</code>`;
  return reason === undefined
    ? markup`<li>${what}${labeled('Before', json(left))}${labeled('After', json(right))}</li>`
    : markup`<li>${what}, ${reason}</li>`;
}

/** What the agent did differently in two trials. It can explain the verdicts, but doesn't change them. */
function traceChanges(before: SavedTrial, after: SavedTrial): Markup {
  const [left, right] = [before.attempts.at(-1)!.records, after.attempts.at(-1)!.records];
  if (left.length !== 1 || right.length !== 1)
    return markup`<p>The traces aren't compared, because that needs exactly one agent run on each side.</p>`;
  const { verdict, findings } = compareTraces(left[0]!, right[0]!);
  return markup`<p>${traceVerdict[verdict]}</p><ul>${findings.map(traceFinding)}</ul>`;
}

function renderTrialPair(number: number, sides: readonly SavedCase[], index: number): Markup {
  const [before, after] = sides.map((item) => item.trials.find(({ trial }) => trial === number));
  const verdict = (trial?: SavedTrial) => (trial ? badge(trial.verdict) : 'none');
  const side = (label: string, trial?: SavedTrial) =>
    trial
      ? foldable(trial.verdict !== 'pass', markup`${label}: ${verdict(trial)}`, trial.attempts.map(renderAttempt))
      : markup`<p>${label}: the report has no trial ${number}.</p>`;
  return markup`<details class="trial"${index ? undefined : markup` open`}><summary>Trial ${number}: ${verdict(before)} before, ${verdict(after)} after</summary>
${before && after && traceChanges(before, after)}
${side('Before', before)}${side('After', after)}</details>
`;
}

function renderPair(pair: CasePair, index: number): Markup | undefined {
  if (!pairHasDetail(pair)) return undefined;
  const [before, after] = [pair.before!, pair.after!];
  // Equal numbers don't mean equal inputs. The traces show that.
  const numbers = [...new Set([before, after].flatMap(failedTrials).map(({ trial }) => trial))].sort((a, b) => a - b);
  return markup`<section class="case" id="case-${index + 1}">
<h3>${pair.name}</h3>
<p class="muted">${after.location}</p>
<p>Before: ${badge(before.verdict)}, ${countsText(before.counts)}</p>${caseNotes(before)}
<p>After: ${badge(after.verdict)}, ${countsText(after.counts)}</p>${caseNotes(after)}
${numbers.map((number, place) => renderTrialPair(number, [before, after], place))}</section>
`;
}

/** Two saved reports, in the order given. `names` are the files as the user wrote them. */
export function renderComparison(
  names: readonly [string, string],
  before: SavedReport,
  after: SavedReport,
  experiment: readonly ExperimentVariable[],
): string {
  const pairing = pairReports(before, after, { experiment });
  const { pairs } = pairing;
  const details = pairs.map(renderPair).filter((detail) => detail !== undefined);
  return page(`Circuit comparison: ${names[0]} and ${names[1]}`, [
    runTable(names, before, after),
    runNotes(before, names[0]),
    runNotes(after, names[1]),
    pairingSummary(pairing),
    experimentNotes(pairs, experiment),
    pairs.length
      ? markup`<h2>Tests</h2>
${table('Tests', ['Test', 'Report', 'Verdict', 'Trials'], pairs.map(pairRows))}${legend}
<p class="muted">Only comparable tests have a change and details. A sum has no change when another number of trials ran. For the other tests, write a page of each report.</p>`
      : undefined,
    details.length ? markup`<h2>What didn't pass, before or after</h2>${details}` : undefined,
  ]);
}
