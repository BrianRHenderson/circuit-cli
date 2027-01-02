// Renders one saved report as an HTML page, and has the parts that every page of `circuit report` shares. A page has no scripts and loads nothing, so it works offline
// and can be sent as a file. It shows the reports as they are: redaction was done when they were written.
import type { Finding, Verdict } from './matchers.js';
import { citedIn, type AgentEvent, type Execution, type SerializedError } from './records.js';
import { pathText, sideText } from './mismatch.js';
import { callFailureText } from './unanswered.js';
import type { SavedAttempt, SavedCase, SavedReport, SavedTrial, TrialCounts } from './report-reader.js';
import type { CaseMetrics } from './saved-metrics.js';
import { plural, readable, runSummary } from './report-terminal.js';
import { exitCode } from './run-report.js';

/** Text that is already markup. Only `markup` makes it, so nothing else gets into the page unescaped. */
export class Markup {
  constructor(readonly text: string) {}
}
export type Part = Markup | string | number | undefined | readonly Part[];

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function toText(part: Part): string {
  if (part === undefined) return '';
  if (part instanceof Markup) return part.text;
  if (typeof part === 'object') return part.map(toText).join('');
  return String(part).replace(/[&<>"']/g, (character) => entities[character]!);
}

/** Fills in a template. Each value is escaped, for text and for quoted attributes. */
export function markup(template: TemplateStringsArray, ...values: Part[]): Markup {
  return new Markup(template.map((text, index) => text + toText(values[index])).join(''));
}

export const foldable = (open: boolean, summary: Part, body: Part) =>
  markup`<details${open ? markup` open` : undefined}><summary>${summary}</summary>
${body}</details>
`;
/** Any value, as JSON, so that `"3"` and `3` or an object and its text stay different. */
export const json = (value: unknown) => markup`<pre>${JSON.stringify(value, null, 2) ?? 'undefined'}</pre>`;
export const labeled = (label: string, value: Part) => markup`<p class="label">${label}</p>${value}`;
export const badge = (verdict: Verdict | 'skip') => markup`<b class="${verdict}">${verdict}</b>`;

const style = markup`
:root { color-scheme: light dark; --line: #d0d7de; --soft: #f6f8fa; --muted: #57606a;
  --series: #257de0; --pass: #1a7f37; --fail: #b91c1c; --error: #9a3412; --inconclusive: #854d0e; }
@media (prefers-color-scheme: dark) { :root { --line: #3d444d; --soft: #1b2129; --muted: #a0a9b4;
  --series: #338ced; --pass: #56d364; --fail: #ff8a80; --error: #ffa657; --inconclusive: #e3b341; } }
body { font: 15px/1.5 system-ui, sans-serif; max-width: 72rem; margin: 0 auto; padding: 1.5rem 1rem 4rem; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; } h2 { font-size: 1.2rem; margin: 2.5rem 0 .5rem; }
h3 { font-size: 1.05rem; margin: 0; } h4 { font-size: 1rem; margin: 1rem 0 .25rem; }
.label { font-size: .85rem; margin: .75rem 0 .25rem; color: var(--muted); }
h1, h2, h3, h4, p, li, dd, summary, td:first-child { overflow-wrap: anywhere; }
p { margin: .25rem 0; }
.text { white-space: pre-wrap; } .muted { color: var(--muted); } .small { font-size: .85rem; }
.notice { border: 1px solid var(--line); border-left-width: 4px; padding: .5rem .75rem; }
pre { background: var(--soft); border: 1px solid var(--line); border-radius: 4px; padding: .5rem .75rem;
  margin: .25rem 0; font: 13px/1.45 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; } dt { color: var(--muted); } dd { margin: 0; }
.scroll { overflow-x: auto; } table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; vertical-align: top; padding: .4rem .6rem; border-bottom: 1px solid var(--line); }
td:first-child { min-width: 12rem; } .wide { min-width: 9rem; } .number { text-align: right; white-space: nowrap; }
section.case { border-top: 1px solid var(--line); padding-top: 1rem; margin-top: 1.5rem; }
.charts { display: flex; flex-wrap: wrap; gap: .5rem 1.5rem; margin: .5rem 0; } figure { margin: 0; } figcaption { font-size: .85rem; }
svg { display: block; max-width: 100%; height: auto; } .axis { stroke: var(--line); }
.line { stroke: var(--series); stroke-width: 2; fill: none; } circle { fill: var(--series); stroke: Canvas; stroke-width: 2; }
details { margin: .5rem 0; padding-left: 1rem; } summary { cursor: pointer; margin-left: -1rem; }
.pass { color: var(--pass); } .fail { color: var(--fail); } .error { color: var(--error); }
.inconclusive { color: var(--inconclusive); } .skip { color: var(--muted); }`;

const notice =
  'Review before sharing. This file contains details from the supplied reports, including tool inputs and outputs.';

/** The policy refuses scripts, requests, forms and another base address, in case a mistake here ever lets markup from a report through. */
export function page(title: string, body: Part): string {
  return markup`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${style}</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p class="notice">${notice}</p>
${body}
</main>
</body>
</html>
`.text;
}

export function countsText(counts: TrialCounts): string {
  if (!counts.planned) return 'no trials';
  const parts = [`${counts.passed} of ${counts.planned} passed`];
  if (counts.failed) parts.push(counts.failed + ' failed');
  if (counts.errors)
    parts.push(plural(counts.errors, 'error') + (counts.blocked ? ` (${counts.blocked} blocked)` : ''));
  if (counts.inconclusive) parts.push(counts.inconclusive + ' inconclusive');
  if (counts.missing) parts.push(counts.missing + ' never ran');
  return parts.join(', ');
}

export function totalCounts(cases: readonly SavedCase[]): TrialCounts {
  const total: TrialCounts = { planned: 0, passed: 0, failed: 0, errors: 0, inconclusive: 0, missing: 0, blocked: 0 };
  for (const { counts } of cases)
    for (const key of Object.keys(total) as (keyof TrialCounts)[]) total[key] += counts[key];
  return total;
}

const results = ['passed', 'failed', 'error', 'inconclusive'];
export const resultText = (run: SavedReport) => `${results[run.exitCode] ?? 'unknown'}, exit code ${run.exitCode}`;
export const startText = ({ startedAt }: SavedReport) =>
  startedAt === undefined ? 'unknown' : new Date(startedAt).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
export const testsText = (run: SavedReport) => runSummary(run, run.durationMs) ?? 'none';

/** What a run says apart from its tests. `file` is for a page with several runs. */
export function runNotes(run: SavedReport, file?: string): Part {
  const of = file === undefined ? '' : ' of ' + file;
  const explained = exitCode(
    run.cases.map((item) => item.verdict),
    !!run.errors.length,
  );
  return [
    explained === run.exitCode
      ? undefined
      : markup`<p>The tests and errors on this page don't explain exit code ${run.exitCode}${of}. The run may have been stopped early, such as by <code>--bail</code>, or a baseline check failed. The results of a baseline check are in the JSON file, under <code>comparison</code>.</p>`,
    run.errors.length
      ? markup`<h2>Errors outside the tests${of}</h2><ul>${run.errors.map((error) => markup`<li class="text">${error}</li>`)}</ul>`
      : undefined,
  ];
}

const summary = (run: SavedReport) => markup`<dl>
<dt>Result</dt><dd>${resultText(run)}</dd>
<dt>Started</dt><dd>${startText(run)}</dd>
<dt>Tests</dt><dd>${testsText(run)}</dd>
<dt>Trials</dt><dd>${countsText(totalCounts(run.cases))}</dd>
</dl>
${runNotes(run)}`;

/** To 0.1 ms. A shorter time keeps one digit, so it doesn't look like 0. */
const rounded = (ms: number | null | undefined) =>
  ms == null ? ms : Number(ms < 1 ? ms.toPrecision(1) : ms.toFixed(1));

/** One recorded number of a case. */
export interface Measure {
  label: string;
  unit?: string;
  value(metrics: CaseMetrics): number | null | undefined;
  /** The part of a total that is known. */
  partial?(metrics: CaseMetrics): number | undefined;
  /** How many runs or calls it is about. */
  of(metrics: CaseMetrics): number | undefined;
  /** A sum over all trials, so it depends on how many ran. */
  total?: boolean;
}
const runs = (m: CaseMetrics) => m.executions;
const calls = (m: CaseMetrics) => m.modelCalls ?? m.executions;
export const median: Measure = { label: 'Median', unit: ' ms', value: (m) => rounded(m.median), of: runs };
export const cost: Measure = {
  label: 'Cost',
  value: (m) => m.cost,
  partial: (m) => m.partialCost,
  of: calls,
  total: true,
};
export const judgeCost: Measure = {
  label: 'Judge cost',
  value: (m) => m.evaluator?.cost,
  of: (m) => m.evaluator?.calls,
  total: true,
};
export const measures: readonly Measure[] = [
  median,
  { label: 'P95', unit: ' ms', value: (m) => rounded(m.p95), of: runs },
  { label: 'Model calls', value: (m) => m.modelCalls, of: runs, total: true },
  { label: 'Tool calls', value: (m) => m.toolCalls, of: runs, total: true },
  { label: 'Tokens', value: (m) => m.tokens, partial: (m) => m.partialTokens, of: calls, total: true },
  cost,
  judgeCost,
];

/** Unknown, partly known, zero and nothing to measure all look different. */
export function measured({ unit = '', value, partial, of }: Measure, metrics: CaseMetrics = {}): string {
  const [known, part] = [value(metrics), partial?.(metrics)];
  if (known != null) return readable(known) + unit;
  if (part !== undefined) return readable(part) + unit + ' (partial)';
  return known === undefined || of(metrics) === 0 ? '-' : '?';
}
export const numberCells = (texts: readonly string[]) => texts.map((text) => markup`<td class="number">${text}</td>`);
export const legend = markup`<p class="muted">The numbers cover every attempt of a test. Median and P95 are of one agent run. ? could not be measured. (partial) is the part that is known. - had nothing to measure, or is not in the report.</p>`;

export function table(label: string, columns: readonly string[], body: Part): Markup {
  const heads = [
    ...columns.map((text) => markup`<th scope="col">${text}</th>`),
    ...measures.map((measure) => markup`<th scope="col" class="number">${measure.label}</th>`),
  ];
  return markup`<div class="scroll" role="region" aria-label="${label}" tabindex="0"><table>
<thead><tr>${heads}</tr></thead>
${body}
</table></div>
`;
}

/** Whether there is more to say about a case than its row in the table. */
export const hasDetail = (item: SavedCase) =>
  !['pass', 'skip'].includes(item.verdict) ||
  !!item.disagreements ||
  !!item.configurationErrors.length ||
  item.trials.some((trial) => trial.verdict !== 'pass');

export const linked = (name: string, index: number, detail: boolean) =>
  detail ? markup`<a href="#case-${index + 1}">${name}</a>` : name;
/** The verdict, trials and numbers of a case. */
export const caseCells = ({ verdict, counts, metrics }: SavedCase) => [
  markup`<td>${badge(verdict)}</td><td class="wide">${countsText(counts)}</td>`,
  ...numberCells(measures.map((measure) => measured(measure, metrics))),
];

function caseTable(cases: readonly SavedCase[]): Markup | undefined {
  if (!cases.length) return undefined;
  const rows = cases.map(
    (
      item,
      index,
    ) => markup`<tr><td>${linked(item.name, index, hasDetail(item))}<br><small class="muted">${item.location}</small></td>${caseCells(item)}</tr>
`,
  );
  return markup`<h2>Tests</h2>
${table(
  'Tests',
  ['Test', 'Verdict', 'Trials'],
  markup`<tbody>
${rows}</tbody>`,
)}${legend}`;
}

/** Where a cited ID is, such as "event 4". An ID from another attempt stays as it is. */
function cited(records: readonly Execution[], id: string): string {
  for (const [index, record] of records.entries()) {
    const found = citedIn(record, id);
    if (!found) continue;
    const place = 'event' in found ? 'event ' + found.event.sequence : 'state ' + found.state.name;
    return records.length > 1 ? `run ${index + 1}, ${place}` : place;
  }
  return id;
}

function judgeLines({ evaluation }: Finding, records: readonly Execution[]): Part {
  if (!evaluation) return undefined;
  const { criterion, evaluator, judge, evidence, appeal } = evaluation;
  const by = ({ provider, model }: typeof evaluator) => provider + ' ' + model;
  return [
    labeled('Judge', markup`<p class="text">${judge ? judge.name + ', ' : ''}${by(evaluator)}: ${criterion}</p>`),
    evidence.map(
      ({ eventId, excerpt }) =>
        markup`<p class="text">Cites ${cited(records, eventId)}${excerpt === undefined ? '' : ': ' + excerpt}</p>`,
    ),
    appeal?.status === 'skipped' ? markup`<p>Not appealed: the run budget was used up.</p>` : undefined,
    appeal && 'original' in appeal
      ? markup`<p class="text">Appeal: ${appeal.status}. First verdict: ${appeal.original.verdict} by ${by(appeal.original.evaluator)}: ${appeal.original.explanation}</p>`
      : undefined,
  ];
}

function renderFinding(finding: Finding, records: readonly Execution[]): Markup {
  const { verdict, matcher, negated, critical, explanation, evidenceIds, expected, actual } = finding;
  const open = verdict === 'pass' ? undefined : markup` open`;
  return markup`<details${open}><summary class="text">${badge(verdict)} ${negated ? 'not.' : ''}${matcher}${critical ? ' (critical)' : ''}: ${explanation}</summary>
${labeled('Expected', json(expected))}${labeled('Observed', json(actual))}
${evidenceIds.length ? markup`<p>Evidence: ${evidenceIds.map((id) => cited(records, id)).join('; ')}</p>` : undefined}
${judgeLines(finding, records)}</details>
`;
}

const renderError = ({ name, message, stack }: SerializedError) => markup`<p class="text">${name}: ${message}</p>
${stack === undefined ? undefined : markup`<details><summary>Stack</summary><pre>${stack}</pre></details>`}`;

/** What an event carries, without its place in the record. The run shows the agent's own input and result. */
function eventBody(event: AgentEvent): Part {
  if (event.type.startsWith('agent.')) return undefined;
  if ('error' in event) return renderError(event.error);
  const hidden = ['id', 'runId', 'sequence', 'timestamp', 'turnId', 'parentId', 'operationId', 'type', 'name'];
  const rest = Object.fromEntries(Object.entries(event).filter(([key]) => !hidden.includes(key)));
  return Object.keys(rest).length ? json(rest) : undefined;
}

function renderRecord(record: Execution, index: number, all: readonly Execution[]): Markup {
  const { status, mode, provenance, metrics, input, output, error, state, events } = record;
  const facts = [
    status,
    mode,
    provenance.adapter,
    provenance.requestedModel,
    readable(rounded(metrics.durationMs)!) + ' ms',
  ];
  return markup`<h4>Run${all.length > 1 ? ` ${index + 1} of ${all.length}` : ''}: ${facts.filter(Boolean).join(', ')}</h4>
${labeled('Input', record.inputAvailable ? json(input) : markup`<p>Not recorded.</p>`)}
${error ? labeled('Error', renderError(error)) : labeled('Output', record.outputAvailable ? json(output) : markup`<p>Not recorded.</p>`)}
${state?.map(({ name, value }) => labeled('State ' + name, json(value)))}
<details open><summary>${plural(events.length, 'event')}</summary><ol>
${events.map(
  (
    event,
  ) => markup`<li value="${event.sequence}">${event.type}${'name' in event ? ' ' + event.name : ''}${eventBody(event)}</li>
`,
)}</ol></details>`;
}

const evidenceText = {
  recorded: undefined,
  blocked: 'Blocked: the setup was refused, for the reason above.',
  missing: 'The agent did not run, or its run was not recorded.',
};

export function renderAttempt(attempt: SavedAttempt, index: number, all: readonly SavedAttempt[]): Part {
  const { verdict, error, mismatch, evidenceError, cleanupErrors, evidence, findings, records, artifacts } = attempt;
  const unanswered = callFailureText(attempt.failure);
  return [
    all.length > 1 ? markup`<h4>Attempt ${index + 1} of ${all.length}: ${badge(verdict)}</h4>` : undefined,
    error === undefined ? undefined : markup`<p class="text">${error}</p>`,
    mismatch && [
      mismatch.path.length ? labeled('First difference', markup`<pre>${pathText(mismatch.path)}</pre>`) : undefined,
      labeled('Expected', markup`<pre>${sideText(mismatch.expected)}</pre>`),
      labeled('Actual', markup`<pre>${sideText(mismatch.actual)}</pre>`),
    ],
    unanswered && markup`<p class="text">${unanswered}</p>`,
    evidenceError &&
      markup`<p class="text">A value could not be recorded, at ${evidenceError.path}: ${evidenceError.reason}. ${evidenceError.hint}</p>`,
    cleanupErrors.map((message) => markup`<p class="text">Cleanup failed: ${message}</p>`),
    evidenceText[evidence] && markup`<p>${evidenceText[evidence]}</p>`,
    findings.map((finding) => renderFinding(finding, records)),
    records.map(renderRecord),
    artifacts.length
      ? labeled('Files', markup`<ul>${artifacts.map((path) => markup`<li><code>${path}</code></li>`)}</ul>`)
      : undefined,
  ];
}

function renderTrial({ trial, verdict, critical, attempts }: SavedTrial, index: number): Markup {
  const open = index ? undefined : markup` open`;
  return markup`<details class="trial"${open}><summary>Trial ${trial}: ${badge(verdict)}${critical ? ', critical violation' : ''}</summary>
${attempts.map(renderAttempt)}</details>
`;
}

export const failedTrials = (item: SavedCase) => item.trials.filter((trial) => trial.verdict !== 'pass');

/** What a case says apart from its trials. */
export function caseNotes(item: SavedCase): Part {
  const message = item.message ? markup`<p class="text">${item.message}</p>` : undefined;
  return [
    item.configurationErrors.map(
      ({ message, blockedTrials }) =>
        markup`<p class="text">${message} (${plural(blockedTrials, 'blocked trial')})</p>`,
    ),
    item.disagreements?.map(({ message }) => markup`<p class="text">The report contradicts itself: ${message}</p>`),
    // It mostly repeats the trials, but only it has an error from outside them, such as in a hook.
    message && failedTrials(item).length ? foldable(false, 'Message of the test', message) : message,
  ];
}

function renderCase(item: SavedCase, index: number): Markup | undefined {
  if (!hasDetail(item)) return undefined;
  return markup`<section class="case" id="case-${index + 1}">
<h3>${badge(item.verdict)} ${item.name}</h3>
<p class="muted">${item.location}</p>
<p>Trials: ${countsText(item.counts)}</p>
${caseNotes(item)}
${failedTrials(item).map(renderTrial)}</section>
`;
}

/** One saved report. Trials that passed are only counted, so the page stays small. `name` is the file's. */
export function renderReport(name: string, run: SavedReport): string {
  const details = run.cases.map(renderCase).filter((detail) => detail !== undefined);
  return page('Circuit report: ' + name, [
    summary(run),
    caseTable(run.cases),
    details.length ? markup`<h2>What didn't pass</h2>${details}` : undefined,
  ]);
}
