// Renders saved reports as one HTML page. The page has no scripts and loads nothing, so it works offline
// and can be sent as a file. It shows the reports as they are: redaction was done when they were written.
import type { Finding, Verdict } from './matchers.js';
import { citedIn, type AgentEvent, type Execution, type SerializedError } from './records.js';
import type { SavedAttempt, SavedCase, SavedReport, SavedTrial, TrialCounts } from './report-reader.js';
import { plural, readable, runSummary } from './report-terminal.js';
import { exitCode } from './run-report.js';

/** Text that is already markup. Only `markup` makes it, so nothing else gets into the page unescaped. */
class Markup {
  constructor(readonly text: string) {}
}
type Part = Markup | string | number | undefined | readonly Part[];

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function toText(part: Part): string {
  if (part === undefined) return '';
  if (part instanceof Markup) return part.text;
  if (typeof part === 'object') return part.map(toText).join('');
  return String(part).replace(/[&<>"']/g, (character) => entities[character]!);
}

/** Fills in a template. Each value is escaped, for text and for quoted attributes. */
function markup(template: TemplateStringsArray, ...values: Part[]): Markup {
  return new Markup(template.map((text, index) => text + toText(values[index])).join(''));
}

/** Any value, as JSON, so that `"3"` and `3` or an object and its text stay different. */
const json = (value: unknown) => markup`<pre>${JSON.stringify(value, null, 2) ?? 'undefined'}</pre>`;
const labeled = (label: string, value: Part) => markup`<p class="label">${label}</p>${value}`;
const badge = (verdict: Verdict | 'skip') => markup`<b class="${verdict}">${verdict}</b>`;

const style = markup`
:root { color-scheme: light dark; --line: #d0d7de; --soft: #f6f8fa; --muted: #57606a;
  --pass: #1a7f37; --fail: #b91c1c; --error: #9a3412; --inconclusive: #854d0e; }
@media (prefers-color-scheme: dark) { :root { --line: #3d444d; --soft: #1b2129; --muted: #a0a9b4;
  --pass: #56d364; --fail: #ff8a80; --error: #ffa657; --inconclusive: #e3b341; } }
body { font: 15px/1.5 system-ui, sans-serif; max-width: 72rem; margin: 0 auto; padding: 1.5rem 1rem 4rem; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; } h2 { font-size: 1.2rem; margin: 2.5rem 0 .5rem; }
h3 { font-size: 1.05rem; margin: 0; } h4 { font-size: 1rem; margin: 1rem 0 .25rem; }
.label { font-size: .85rem; margin: .75rem 0 .25rem; color: var(--muted); }
h1, h2, h3, h4, p, li, dd, summary, td:first-child { overflow-wrap: anywhere; }
p { margin: .25rem 0; }
.text { white-space: pre-wrap; } .muted { color: var(--muted); }
.notice { border: 1px solid var(--line); border-left-width: 4px; padding: .5rem .75rem; }
pre { background: var(--soft); border: 1px solid var(--line); border-radius: 4px; padding: .5rem .75rem;
  margin: .25rem 0; font: 13px/1.45 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; } dt { color: var(--muted); } dd { margin: 0; }
.scroll { overflow-x: auto; } table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; vertical-align: top; padding: .4rem .6rem; border-bottom: 1px solid var(--line); }
td:first-child { min-width: 12rem; } td:nth-child(3) { min-width: 9rem; } .number { text-align: right; white-space: nowrap; }
section.case { border-top: 1px solid var(--line); padding-top: 1rem; margin-top: 1.5rem; }
details { margin: .5rem 0; padding-left: 1rem; } summary { cursor: pointer; margin-left: -1rem; }
.pass { color: var(--pass); } .fail { color: var(--fail); } .error { color: var(--error); }
.inconclusive { color: var(--inconclusive); } .skip { color: var(--muted); }`;

const notice =
  'Review before sharing. This file contains details from the supplied reports, including tool inputs and outputs.';

/** The policy refuses scripts, requests, forms and another base address, in case a mistake here ever lets markup from a report through. */
function page(title: string, body: Part): string {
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

function countsText(counts: TrialCounts): string {
  if (!counts.planned) return 'no trials';
  const parts = [`${counts.passed} of ${counts.planned} passed`];
  if (counts.failed) parts.push(counts.failed + ' failed');
  if (counts.errors)
    parts.push(plural(counts.errors, 'error') + (counts.blocked ? ` (${counts.blocked} blocked)` : ''));
  if (counts.inconclusive) parts.push(counts.inconclusive + ' inconclusive');
  if (counts.missing) parts.push(counts.missing + ' never ran');
  return parts.join(', ');
}

function totalCounts(cases: readonly SavedCase[]): TrialCounts {
  const total: TrialCounts = { planned: 0, passed: 0, failed: 0, errors: 0, inconclusive: 0, missing: 0, blocked: 0 };
  for (const { counts } of cases)
    for (const key of Object.keys(total) as (keyof TrialCounts)[]) total[key] += counts[key];
  return total;
}

const results = ['passed', 'failed', 'error', 'inconclusive'];

function summary(run: SavedReport): Markup {
  const explained = exitCode(
    run.cases.map((item) => item.verdict),
    !!run.errors.length,
  );
  const started = run.startedAt && new Date(run.startedAt).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return markup`<dl>
<dt>Result</dt><dd>${results[run.exitCode] ?? 'unknown'}, exit code ${run.exitCode}</dd>
<dt>Started</dt><dd>${started ?? 'unknown'}</dd>
<dt>Tests</dt><dd>${runSummary(run, run.durationMs) ?? 'none'}</dd>
<dt>Trials</dt><dd>${countsText(totalCounts(run.cases))}</dd>
</dl>
${
  explained === run.exitCode
    ? undefined
    : markup`<p>The tests and errors on this page don't explain exit code ${run.exitCode}. The run may have been stopped early, such as by <code>--bail</code>, or a baseline check failed. The results of a baseline check are in the JSON file, under <code>comparison</code>.</p>`
}
${
  run.errors.length
    ? markup`<h2>Errors outside the tests</h2><ul>${run.errors.map((error) => markup`<li class="text">${error}</li>`)}</ul>`
    : undefined
}`;
}

interface Measure {
  unit?: string;
  /** The part of the total that is known. */
  partial?: number;
  /** How many runs or calls the number is about. */
  of?: number;
}
/** A recorded number. Unknown, partly known, zero and nothing to measure all look different. */
function measured(value: number | null | undefined, { unit = '', partial, of }: Measure = {}): string {
  if (value != null) return readable(value) + unit;
  if (partial !== undefined) return readable(partial) + unit + ' (partial)';
  return value === undefined || of === 0 ? '-' : '?';
}
/** To 0.1 ms. A shorter time keeps one digit, so it doesn't look like 0. */
const rounded = (ms: number | null | undefined) =>
  ms == null ? ms : Number(ms < 1 ? ms.toPrecision(1) : ms.toFixed(1));

/** Whether there is more to say about a case than its row in the table. */
const hasDetail = (item: SavedCase) =>
  !['pass', 'skip'].includes(item.verdict) ||
  !!item.disagreements ||
  !!item.configurationErrors.length ||
  item.trials.some((trial) => trial.verdict !== 'pass');

function caseRow(item: SavedCase, index: number): Markup {
  const { metrics: m } = item;
  const name = hasDetail(item) ? markup`<a href="#case-${index + 1}">${item.name}</a>` : item.name;
  const runs = { of: m?.executions };
  const numbers = [
    measured(rounded(m?.median), { unit: ' ms', ...runs }),
    measured(rounded(m?.p95), { unit: ' ms', ...runs }),
    measured(m?.modelCalls, runs),
    measured(m?.toolCalls, runs),
    measured(m?.tokens, { partial: m?.partialTokens, of: m?.modelCalls ?? m?.executions }),
    measured(m?.cost, { partial: m?.partialCost, of: m?.modelCalls ?? m?.executions }),
    measured(m?.evaluator?.cost, { of: m?.evaluator?.calls }),
  ];
  return markup`<tr><td>${name}<br><small class="muted">${item.location}</small></td><td>${badge(item.verdict)}</td><td>${countsText(item.counts)}</td>${numbers.map((text) => markup`<td class="number">${text}</td>`)}</tr>
`;
}

function caseTable(cases: readonly SavedCase[]): Markup | undefined {
  if (!cases.length) return undefined;
  const numbers = ['Median', 'P95', 'Model calls', 'Tool calls', 'Tokens', 'Cost', 'Judge cost'];
  return markup`<h2>Tests</h2>
<div class="scroll" role="region" aria-label="Tests" tabindex="0"><table>
<thead><tr><th scope="col">Test</th><th scope="col">Verdict</th><th scope="col">Trials</th>${numbers.map((text) => markup`<th scope="col" class="number">${text}</th>`)}</tr></thead>
<tbody>
${cases.map(caseRow)}</tbody>
</table></div>
<p class="muted">The numbers cover every attempt of a test. Median and P95 are of one agent run. ? could not be measured. (partial) is the part that is known. - had nothing to measure, or is not in the report.</p>`;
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
    measured(rounded(metrics.durationMs), { unit: ' ms' }),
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

function renderAttempt(attempt: SavedAttempt, index: number, all: readonly SavedAttempt[]): Part {
  const { verdict, error, evidenceError, cleanupErrors, evidence, findings, records, artifacts } = attempt;
  return [
    all.length > 1 ? markup`<h4>Attempt ${index + 1} of ${all.length}: ${badge(verdict)}</h4>` : undefined,
    error === undefined ? undefined : markup`<p class="text">${error}</p>`,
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

function renderCase(item: SavedCase, index: number): Markup | undefined {
  if (!hasDetail(item)) return undefined;
  const trials = item.trials.filter((trial) => trial.verdict !== 'pass');
  const message = item.message ? markup`<p class="text">${item.message}</p>` : undefined;
  return markup`<section class="case" id="case-${index + 1}">
<h3>${badge(item.verdict)} ${item.name}</h3>
<p class="muted">${item.location}</p>
<p>Trials: ${countsText(item.counts)}</p>
${item.configurationErrors.map(
  ({ message, blockedTrials }) => markup`<p class="text">${message} (${plural(blockedTrials, 'blocked trial')})</p>`,
)}
${item.disagreements?.map(({ message }) => markup`<p class="text">The report contradicts itself: ${message}</p>`)}
${
  // It mostly repeats the trials, but only it has an error from outside them, such as in a hook.
  message && trials.length ? markup`<details><summary>Message of the test</summary>${message}</details>` : message
}
${trials.map(renderTrial)}</section>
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
