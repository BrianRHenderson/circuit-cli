// The terminal reporter. Compact by default: a one-trial pass is one line, a failure prints its
// cause once, and a summary closes the run. `verbose` prints every count, both intervals and every
// failed trial's timeline.
import { unitsToCost } from './run-budget.js';
import { isAbsolute, relative, sep } from 'node:path';
import type { Finding } from './matchers.js';
import type { StateEntry } from './records.js';
import type { CaseReport, RunReport } from './report.js';
import type { summarizeAppeals } from './trials.js';
import { describeUnused } from './unused-scripts.js';

export interface TerminalOptions {
  /** Print both intervals, every count and evidence for passing attempts too. */
  verbose?: boolean;
  /** Wall time of the run, for the summary line. */
  durationMs?: number;
  /** Folder that locations are shown relative to. Default `process.cwd()`. */
  cwd?: string;
  /** Lines printed after the cases, before the summary, such as the live overlap note. */
  notes?: readonly string[];
}
type Report = NonNullable<CaseReport['report']>;
type Interval = Report['recordedSuccessInterval'];

/**
 * `file:line` relative to `cwd`, with forward slashes on every platform. A file outside `cwd`, or
 * on another drive, keeps its full path.
 */
export function displayLocation(location: string, cwd = process.cwd(), path = { isAbsolute, relative, sep }) {
  const match = location.match(/^(.*?)(:\d+)?$/);
  const file = match?.[1] ?? location;
  const line = match?.[2] ?? '';
  const slashes = (p: string) => p.split(path.sep).join('/');
  if (!path.isAbsolute(file)) return slashes(file) + line;
  const shown = path.relative(cwd, file);
  const outside = shown === '..' || shown.startsWith('..' + path.sep) || path.isAbsolute(shown);
  return outside ? location : slashes(shown) + line;
}
function percent(value: number) {
  return (100 * value).toFixed(1) + '%';
}
/** A measured number without floating-point noise such as 0.30000000000000004. Small values keep their digits. */
function readable(value: number) {
  return String(Number(value.toPrecision(12)));
}
export function plural(count: number, word: string) {
  return count + ' ' + word + (count === 1 ? '' : 's');
}
function appealLine(a: ReturnType<typeof summarizeAppeals>) {
  const appealed = a.upheld + a.overturned;
  if (!appealed && !a.skipped) return [];
  return [`appeals ${appealed} (upheld ${a.upheld}, overturned ${a.overturned}, skipped ${a.skipped})`];
}
function overturned(f: Finding) {
  const appeal = f.evaluation?.appeal;
  return appeal?.status === 'overturned' ? ` (overturned on appeal, was ${appeal.original.verdict})` : '';
}

function caseHeader(c: CaseReport, options: TerminalOptions) {
  const header = c.verdict.toUpperCase() + ' ' + c.name + ' (' + displayLocation(c.location, options.cwd) + ')';
  const median = c.report?.metrics.median;
  const quiet = !options.verbose && c.report?.planned === 1 && c.verdict === 'pass';
  return quiet && median != null ? header + ' ' + median.toFixed(1) + ' ms' : header;
}

/** The counts line. Compact mode leaves out zero counts. */
function countsLine(report: Report, verbose: boolean) {
  const head = report.passed + '/' + report.planned + ' passed (' + percent(report.passRate) + ')';
  if (verbose)
    return [
      head,
      report.failed + ' failed',
      plural(report.criticalViolations, 'critical violation'),
      report.errors + ' errors',
      report.inconclusive + ' inconclusive',
      report.missing + ' missing',
    ].join(', ');
  const parts = [head];
  if (report.failed) parts.push(report.failed + ' failed');
  if (report.criticalViolations) parts.push(plural(report.criticalViolations, 'critical violation'));
  if (report.errors) parts.push(plural(report.errors, 'error'));
  if (report.inconclusive) parts.push(report.inconclusive + ' inconclusive');
  if (report.missing) parts.push(plural(report.missing, 'trial') + ' never ran');
  return parts.join(', ');
}
function verboseInterval(label: string, value: Interval) {
  return value
    ? label + ' (' + value.successes + '/' + value.total + '): 95% Wilson interval [' +
        percent(value.lower) + ', ' + percent(value.upper) + ']'
    : label + ': unavailable (no trials in denominator)';
}
function compactInterval(value: Interval) {
  return value ? '95% CI ' + percent(value.lower) + ' to ' + percent(value.upper) : undefined;
}
/** Interval lines. Compact mode prints the conclusive interval, and the recorded one only when it differs. */
function intervalLines(report: Report, verbose: boolean): string[] {
  if (verbose)
    return [
      verboseInterval('Recorded success', report.recordedSuccessInterval),
      verboseInterval('Conclusive success', report.conclusiveSuccessInterval),
    ];
  const lines: string[] = [];
  const conclusive = compactInterval(report.conclusiveSuccessInterval);
  if (conclusive) lines.push(conclusive + ' (' + report.passed + ' of ' + (report.passed + report.failed) + ' conclusive trials)');
  const differs = report.inconclusive || report.errors || report.missing;
  const recorded = compactInterval(report.recordedSuccessInterval);
  if (differs && recorded) lines.push(recorded + ' counting inconclusive, errored and missing trials as failures');
  return lines;
}
/** The metrics line. One trial has no spread, so `single` leaves out the median and P95. */
function metricsLine(report: Report, single = false): string | undefined {
  const m = report.metrics;
  if (!m.executions) return undefined;
  // Leave out a metric the adapter declares it can't observe; keep '?' for metrics that should
  // have been observable but weren't.
  const records = report.trials.flatMap((t) => t.attempts.flatMap((a) => a.records));
  const unobservable = (key: 'tools' | 'models' | 'usage') =>
    records.length > 0 && records.every((r) => r.coverage?.[key] === 'unavailable');
  const display = (total: number | null | undefined, partial?: number) =>
    total != null ? readable(total) : partial === undefined ? '?' : readable(partial) + ' (partial)';
  const breakdown = (values: typeof m | typeof m.evaluator, prefix = '') => {
    const counts: string[] = [];
    function add(label: string, total?: number, partial?: number) {
      if (total !== undefined || partial !== undefined) counts.push(prefix + label + ' ' + display(total, partial));
    }
    add('input', values.inputTokens, values.partialInputTokens);
    add('output', values.outputTokens, values.partialOutputTokens);
    add('cached', values.cachedTokens, values.partialCachedTokens);
    add('reasoning', values.reasoningTokens, values.partialReasoningTokens);
    return counts;
  };
  const parts = [
    ...(single ? [] : ['Median ' + m.median?.toFixed(1) + ' ms', 'P95 ' + m.p95?.toFixed(1) + ' ms']),
    ...(unobservable('models') ? [] : ['model calls ' + (m.modelCalls ?? '?')]),
    ...(unobservable('tools') ? [] : ['tools ' + (m.toolCalls ?? '?')]),
    ...(unobservable('models') ? [] : ['steps ' + (m.steps ?? '?')]),
    ...(unobservable('usage') && m.partialTokens === undefined && m.partialCost === undefined
      ? []
      : [
          'tokens ' + display(m.tokens, m.partialTokens),
          'cost ' + display(m.cost, m.partialCost),
          'average ' + display(m.averageCost),
        ]),
    ...breakdown(m),
    ...breakdown(m.evaluator, 'evaluator '),
    ...(m.evaluator.calls ? ['evaluator cost ' + display(m.evaluator.cost)] : []),
    ...appealLine(m.evaluator.appeals),
  ];
  return parts.length ? parts.join(', ') : undefined;
}
function findingLines(f: Finding): string[] {
  const values = 'expected ' + JSON.stringify(f.expected) + ' observed ' + JSON.stringify(f.actual);
  if (f.verdict === 'inconclusive') {
    // The explanation already states the claim, negation included, and its reason; the fix and
    // link follow on further lines. The values go last, on their own line.
    const [claim = '', ...rest] = f.explanation.split('\n');
    return [f.matcher + ' ' + claim, ...rest.map((line) => '  ' + line.trim()), '  ' + values];
  }
  return [f.matcher + ' ' + (f.negated ? 'not ' : '') + f.explanation + overturned(f) + ' ' + values];
}
/** Scripted replies left over, one line per distinct set with the number of trials that left it. */
function unusedScriptLines(report: Report): string[] {
  const trials = new Map<string, number>();
  for (const { unusedScripts } of report.trials)
    if (unusedScripts) {
      const text = describeUnused(unusedScripts);
      trials.set(text, (trials.get(text) ?? 0) + 1);
    }
  return Array.from(
    trials,
    ([text, count]) => 'NOTE unused scripted replies' + (report.planned === 1 ? '' : ' in ' + count + ' of ' + plural(report.planned, 'trial')) + ': ' + text,
  );
}
/** What went wrong in each failed attempt: the cause once, the trace and the evidence files. */
function trialLines(report: Report, verbose: boolean): string[] {
  const lines: string[] = [];
  const single = report.planned === 1;
  for (const t of report.trials)
    for (const a of t.attempts) {
      // A configuration error is printed once, grouped, above the trials. A trial blocked before it
      // collected anything has nothing more to show; one blocked part way through keeps the
      // executions, findings and evidence files it collected first.
      const partial = a.configurationError && (a.records.length || a.findings.length || a.artifacts.length);
      if (a.configurationError && !partial) continue;
      if (a.verdict !== 'pass') {
        const findings = a.findings.filter((f) => f.verdict !== 'pass');
        // A failed matcher's error repeats its finding, so compact mode prints only the finding.
        const repeated = findings.some((f) => a.error?.includes(f.explanation));
        const cause = partial ? '' : verbose || a.evidenceError || !repeated ? a.error ?? '' : '';
        const label = partial
          ? 'Trial ' + t.trial + ' blocked' + (a.records.length ? ' after ' + a.records.length + (a.records.length === 1 ? ' execution' : ' executions') : '')
          : single && !verbose ? '' : 'Trial ' + t.trial + ' ' + a.verdict + ' ';
        if (label || cause) lines.push((label + cause).trimEnd());
        const indent = label ? '  ' : '';
        for (const f of findings) lines.push(...findingLines(f).map((line) => indent + line));
        for (const r of a.records) {
          lines.push(
            indent + '  ' +
              r.events.map((e) => e.sequence + ' ' + e.type + ('name' in e ? ' ' + e.name : '')).join(' → '),
          );
          for (const entry of r.state ?? []) lines.push(indent + '  ' + stateLine(entry, verbose));
        }
      }
      if (verbose || a.verdict !== 'pass') for (const artifact of a.artifacts) lines.push('Evidence ' + artifact);
    }
  return lines;
}
const STATE_WIDTH = 120;
/** One state entry as `state name value`. Compact mode shortens a long value. */
function stateLine(entry: StateEntry, verbose: boolean) {
  const value = JSON.stringify(entry.value);
  const shown = verbose || value.length <= STATE_WIDTH ? value : value.slice(0, STATE_WIDTH - 1) + '…';
  return 'state ' + entry.name + ' ' + shown;
}
function caseLines(c: CaseReport, options: TerminalOptions): string[] {
  const verbose = !!options.verbose;
  const lines = [caseHeader(c, options)];
  const report = c.report;
  // Without a report this is a plain Vitest failure, and its message is all there is. With one,
  // the trial lines below carry the cause.
  if (!report || verbose) {
    if (c.message) lines.push('  ' + c.message);
    if (!report) return lines;
  }
  const body: string[] = [];
  const single = !verbose && report.planned === 1;
  if (verbose || report.planned > 1) body.push(countsLine(report, verbose), ...intervalLines(report, verbose));
  for (const o of report.cliOverrides ?? [])
    body.push('CLI ' + o.setting + ' ' + JSON.stringify(o.cli) + " replaced the test's " + JSON.stringify(o.test));
  // A one-trial pass stays one line; its time is on the header.
  const metrics = single && c.verdict === 'pass' ? undefined : metricsLine(report, single);
  if (metrics) body.push(metrics);
  for (const diagnostic of report.configurationErrors ?? [])
    body.push(diagnostic.message + ' (' + diagnostic.blockedTrials + ' blocked ' + (diagnostic.blockedTrials === 1 ? 'trial' : 'trials') + ')');
  body.push(...unusedScriptLines(report), ...trialLines(report, verbose));
  return [...lines, ...body.map((line) => '  ' + line)];
}
function baselineLines(run: RunReport): string[] {
  if (!run.comparison) return [];
  if (!run.comparison.some((c) => c.rules))
    return ['Baseline observations\n' + JSON.stringify(run.comparison, null, 2)];
  const lines = ['Baseline comparison'];
  for (const c of run.comparison) {
    lines.push('  ' + c.id + ': ' + c.state);
    if (c.configChanged || c.agentChanged) lines.push('    WARNING agent or configuration changed');
    if (c.stateChanged) lines.push('    WARNING the state the agent left changed');
    if (c.stateIgnoreChanged) lines.push('    NOTE state.ignore changed; state compared using the baseline list. Save a new baseline.');
    for (const rule of c.rules ?? [])
      lines.push(
        '    ' + rule.status.toUpperCase() + ' ' + rule.rule + ': baseline ' + (rule.baseline === null ? '?' : readable(rule.baseline)) +
          ', observed ' + (rule.observed === null ? '?' : readable(rule.observed)) + ', threshold ' + rule.threshold + ' ' + rule.units +
          (rule.reason ? ' (' + rule.reason + ')' : ''),
      );
  }
  return lines;
}
/** A cost from the run budget's ledger, which counts in billionths. */
function cost(units: string) {
  return readable(unitsToCost(BigInt(units)));
}
/** The run budget: one line per scope that was limited or used, then what it stopped. */
function runBudgetLines(budget: NonNullable<RunReport['runBudget']>): string[] {
  const lines = ['Run budget (' + budget.enforcement + ')'];
  for (const name of ['overall', 'agent', 'evaluator'] as const) {
    const scope = budget[name];
    const limited = scope.modelCallsLimit !== null || scope.costLimitUnits !== null;
    if (name !== 'overall' && !limited && !scope.calls) continue;
    const parts = [
      scope.modelCallsLimit === null
        ? plural(scope.calls, 'model call')
        : scope.calls + ' of ' + plural(scope.modelCallsLimit, 'model call'),
      'cost ' + cost(scope.spentUnits) + (scope.costLimitUnits === null ? '' : ' of ' + cost(scope.costLimitUnits)),
      ...(scope.pendingUnits === '0' ? [] : [cost(scope.pendingUnits) + ' reserved']),
      ...(scope.missingCosts ? [plural(scope.missingCosts, 'call') + ' without a confirmed cost'] : []),
      ...(scope.overrunUnits === '0' ? [] : ['over by ' + cost(scope.overrunUnits)]),
    ];
    lines.push('  ' + name + ': ' + parts.join(', '));
  }
  const { admitted, refused, limit } = budget.appeals;
  if (admitted || refused || limit !== null)
    lines.push('  appeals: ' + admitted + (limit === null ? '' : ' of ' + limit) + (refused ? ', ' + refused + ' refused' : ''));
  const reasons = new Map<string, number>();
  for (const { reason } of budget.blocked) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  for (const [reason, count] of reasons) lines.push('  blocked ' + plural(count, 'call') + ': ' + reason);
  if (budget.halted) lines.push('  halted: ' + budget.halted);
  return lines;
}
/** "5 tests: 3 passed, 1 failed, 1 inconclusive (1.2 s)", leaving out zero counts. */
export function runSummary(run: RunReport, durationMs?: number) {
  if (!run.cases.length) return undefined;
  const order = [
    ['pass', 'passed'],
    ['fail', 'failed'],
    ['inconclusive', 'inconclusive'],
    ['error', 'errors'],
    ['skip', 'skipped'],
  ] as const;
  const parts = order.flatMap(([verdict, word]) => {
    const count = run.cases.filter((c) => c.verdict === verdict).length;
    return count ? [count + ' ' + (verdict === 'error' && count === 1 ? 'error' : word)] : [];
  });
  const time = durationMs === undefined ? '' : ' (' + (durationMs / 1000).toFixed(2) + ' s)';
  return plural(run.cases.length, 'test') + ': ' + parts.join(', ') + time;
}
export function terminal(run: RunReport, options: TerminalOptions = {}) {
  const lines = run.errors.map((message) => 'ERROR ' + message);
  if (run.runBudget) lines.push(...runBudgetLines(run.runBudget));
  for (const c of run.cases) lines.push(...caseLines(c, options));
  lines.push(...baselineLines(run));
  for (const note of options.notes ?? []) lines.push('', note);
  const summary = runSummary(run, options.durationMs);
  if (summary) lines.push('', summary);
  return lines.join('\n');
}
