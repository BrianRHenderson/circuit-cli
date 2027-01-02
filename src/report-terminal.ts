// The terminal reporter. Compact by default: a one-trial pass is one line, a failure prints its
// cause once, and a summary closes the run. `verbose` prints every count and every
// failed trial's timeline.
import { isAbsolute, relative, sep } from 'node:path';
import { countedCalls, groupTrials, trialsText } from './alike-trials.js';
import type { Finding } from './matchers.js';
import { mismatchLines } from './mismatch.js';
import type { Execution, StateEntry } from './records.js';
import type { CaseReport, Comparison, RunReport } from './run-report.js';
import type { summarizeAppeals, TrialOutcome } from './trials.js';
import { callFailureText, savedUnansweredCalls } from './unanswered.js';
import { describeUnused } from './unused-scripts.js';

export interface TerminalOptions {
  /** Print every count, and evidence for passing attempts too. */
  verbose?: boolean;
  /** Wall time of the run, for the summary line. */
  durationMs?: number;
  /** Folder that locations are shown relative to. Default `process.cwd()`. */
  cwd?: string;
  /** Cases that `-t` left out, and nothing else skipped. Compact text only counts them. */
  leftOut?: ReadonlySet<CaseReport>;
}
type Report = NonNullable<CaseReport['report']>;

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
export function readable(value: number) {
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
/** The interval over the trials that passed or failed. Without any, the counts say it all. */
function intervalLine({ conclusiveSuccessInterval: interval }: Report): string[] {
  if (!interval) return [];
  return [
    `95% CI ${percent(interval.lower)} to ${percent(interval.upper)} (${interval.successes} of ${interval.total} conclusive trials)`,
  ];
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
    ([text, count]) =>
      'NOTE unused scripted replies' +
      (report.planned === 1 ? '' : ' in ' + count + ' of ' + plural(report.planned, 'trial')) +
      ': ' +
      text,
  );
}
/** Which attempt of a trial, when it had several. */
const attemptText = (index: number, { attempts }: TrialOutcome) =>
  attempts.length > 1 ? ` (attempt ${index + 1} of ${attempts.length})` : '';
/**
 * Executions without any reply from the live model in the attempts that decided, which a pass would hide. One
 * line per count. Verbose has earlier attempts too, and executions where only some of the calls got a reply.
 */
function unansweredLines(report: Report, verbose: boolean): string[] {
  const single = report.planned === 1;
  const notes = new Map<string, { what: string; trials: Set<string> }>();
  for (const trial of report.trials)
    for (const [index, { unansweredCalls, failure }] of trial.attempts.entries()) {
      const decided = index === trial.attempts.length - 1;
      // With one trial, the line below its error already says so.
      if (!verbose && (!decided || (single && callFailureText(failure)))) continue;
      for (const { calls, replies } of savedUnansweredCalls.parse(unansweredCalls) ?? []) {
        if (replies && !verbose) continue;
        const count = `${replies} of ${plural(calls, 'live model call')} answered`;
        const note = notes.get(count) ?? {
          what: replies ? 'a model call got no reply' : 'no model reply',
          trials: new Set(),
        };
        notes.set(count, note);
        note.trials.add((single ? '' : trial.trial) + attemptText(index, trial));
      }
    }
  return Array.from(notes, ([count, { what, trials }]) => {
    const where = (single ? '' : trials.size === 1 ? ' of trial ' : ' of trials ') + [...trials].join(', ');
    return `NOTE ${what} in an execution${where}: ${count}`;
  });
}
const MAX_CALLS = 10;
/** The calls behind a failed count. The number alone doesn't show what the agent asked for. */
function callLines(f: Finding, records: readonly Execution[]): string[] {
  const calls = countedCalls(f, records);
  const lines = calls
    .slice(0, MAX_CALLS)
    .map(({ sequence, name, input }) => `  event ${sequence} ${name} ${cut(JSON.stringify(input), STATE_WIDTH)}`);
  return calls.length > MAX_CALLS ? [...lines, `  and ${calls.length - MAX_CALLS} more`] : lines;
}
/** Each run's events on one line, and the state that was read after it. */
function recordLines(records: readonly Execution[], verbose: boolean): string[] {
  return records.flatMap((r) => [
    r.events.map((e) => e.sequence + ' ' + e.type + ('name' in e ? ' ' + e.name : '')).join(' → '),
    ...(r.state ?? []).map((entry) => stateLine(entry, verbose)),
  ]);
}
/** A failure that several trials share, once, and then what each of them left. */
function groupLines(group: readonly TrialOutcome[]): string[] {
  const attempts = group.map((t) => ({ trial: t.trial, ...t.attempts[0]! }));
  const { verdict, error = '', mismatch, failure, findings, records } = attempts[0]!;
  const failed = findings.filter((f) => f.verdict !== 'pass');
  const repeated = failed.some((f) => error.includes(f.explanation));
  const runs = attempts.map((a) => recordLines(a.records, false));
  const isSameRun = runs.every((run) => run.join('\n') === runs[0]!.join('\n'));
  return [
    ...`${trialsText(group)} ${verdict} ${repeated ? '' : error}`.trimEnd().split('\n'),
    ...[...mismatchLines(mismatch), callFailureText(failure) ?? []].flat().map((line) => '  ' + line),
    ...failed.flatMap((f) => [...findingLines(f), ...callLines(f, records)]).map((line) => '  ' + line),
    ...(isSameRun ? runs[0]! : []).map((line) => '    ' + line),
    ...attempts.flatMap((a, index) => [
      // Without a file, the run's ID finds it in the JSON report.
      '  Trial ' + a.trial + (a.artifacts.length ? '' : a.records.map((r) => ' run ' + r.id).join()),
      ...(isSameRun ? [] : runs[index]!).map((line) => '    ' + line),
      ...a.artifacts.map((artifact) => '    Evidence ' + artifact),
    ]),
  ];
}
/** What went wrong in each failed attempt: the cause once, the trace and the evidence files. */
function trialLines(report: Report, verbose: boolean): string[] {
  const lines: string[] = [];
  const single = report.planned === 1;
  for (const group of verbose ? report.trials.map((t) => [t]) : groupTrials(report.trials)) {
    if (group.length > 1) {
      lines.push(...groupLines(group));
      continue;
    }
    const t = group[0]!;
    for (const [index, a] of t.attempts.entries()) {
      // A configuration error is printed once, grouped, above the trials. A trial blocked before it
      // collected anything has nothing more to show; one blocked part way through keeps the
      // executions, findings and evidence files it collected first.
      const partial = a.configurationError && (a.records.length || a.findings.length || a.artifacts.length);
      if (a.configurationError && !partial) continue;
      if (a.verdict !== 'pass') {
        const findings = a.findings.filter((f) => f.verdict !== 'pass');
        // A failed matcher's error repeats its finding, so compact mode prints only the finding.
        const repeated = findings.some((f) => a.error?.includes(f.explanation));
        const cause = partial ? '' : verbose || a.evidenceError || !repeated ? (a.error ?? '') : '';
        const label = partial
          ? 'Trial ' +
            t.trial +
            ' blocked' +
            (a.records.length
              ? ' after ' + a.records.length + (a.records.length === 1 ? ' execution' : ' executions')
              : '')
          : single && !verbose
            ? ''
            : 'Trial ' + t.trial + ' ' + a.verdict + ' ';
        const indent = label ? '  ' : '';
        const difference = mismatchLines(a.mismatch);
        // Vitest's message can have a second line. With the difference below it, all of it has to line up.
        if (label || cause)
          lines.push(...(difference.length ? (label + cause).split('\n') : [(label + cause).trimEnd()]));
        lines.push(...difference.map((line) => indent + line));
        const unanswered = callFailureText(a.failure);
        if (unanswered) lines.push(indent + unanswered + attemptText(index, t));
        for (const f of findings)
          lines.push(...[...findingLines(f), ...callLines(f, a.records)].map((line) => indent + line));
        lines.push(...recordLines(a.records, verbose).map((line) => indent + '  ' + line));
      }
      if (verbose || a.verdict !== 'pass') for (const artifact of a.artifacts) lines.push('Evidence ' + artifact);
    }
  }
  return lines;
}
const STATE_WIDTH = 120;
const cut = (text: string, width: number) => (text.length <= width ? text : text.slice(0, width - 1) + '…');
/** One state entry as `state name value`. Compact mode shortens a long value. */
function stateLine(entry: StateEntry, verbose: boolean) {
  const value = JSON.stringify(entry.value);
  return 'state ' + entry.name + ' ' + (verbose ? value : cut(value, STATE_WIDTH));
}
/** One test as text: its verdict, then what a reader needs to understand it. */
export function caseLines(c: CaseReport, options: TerminalOptions = {}): string[] {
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
  if (verbose || report.planned > 1) body.push(countsLine(report, verbose), ...intervalLine(report));
  for (const o of report.cliOverrides ?? [])
    body.push('CLI ' + o.setting + ' ' + JSON.stringify(o.cli) + " replaced the test's " + JSON.stringify(o.test));
  // A one-trial pass stays one line; its time is on the header.
  const metrics = single && c.verdict === 'pass' ? undefined : metricsLine(report, single);
  if (metrics) body.push(metrics);
  for (const diagnostic of report.configurationErrors ?? [])
    body.push(
      diagnostic.message +
        ' (' +
        diagnostic.blockedTrials +
        ' blocked ' +
        (diagnostic.blockedTrials === 1 ? 'trial' : 'trials') +
        ')',
    );
  body.push(...unansweredLines(report, verbose), ...unusedScriptLines(report), ...trialLines(report, verbose));
  return [...lines, ...body.map((line) => '  ' + line)];
}
/** What moved between a baseline's case and this run's, on one line. */
function observedChange({ before, after }: Comparison): string[] {
  if (!before || !after) return [];
  const measured = [
    ['pass rate', before.passRate, after.passRate, percent],
    ['median ms', before.median, after.median, (value: number) => value.toFixed(1)],
    ['P95 ms', before.p95, after.p95, (value: number) => value.toFixed(1)],
    ['model calls', before.modelCalls, after.modelCalls, readable],
    ['cost', before.cost, after.cost, readable],
    ['critical violations', before.critical, after.critical, readable],
    ['trials', before.sample, after.sample, readable],
  ] as const;
  const moved = measured.flatMap(([name, was, now, show]) => {
    const [from, to] = [was, now].map((value) => (value === null ? '?' : show(value)));
    return from === to ? [] : [`${name} ${from} to ${to}`];
  });
  return [moved.length ? moved.join(', ') : 'no measured change'];
}
/** A case's test name and file. A stable ID is a hash, which names nothing to a reader. */
function comparedName(c: Comparison, current: CaseReport | undefined, options: TerminalOptions) {
  const name = current?.name ?? c.before?.name;
  if (name === undefined) return c.id;
  const file = current ? ' (' + displayLocation(current.location, options.cwd) + ')' : '';
  return name + file + (options.verbose ? ' [' + c.id + ']' : '');
}
function baselineLines(run: RunReport, options: TerminalOptions): string[] {
  if (!run.comparison) return [];
  const lines = ['Baseline comparison'];
  const byId = new Map(run.cases.map((test) => [test.id, test]));
  for (const c of run.comparison) {
    lines.push('  ' + comparedName(c, byId.get(c.id), options) + ': ' + c.state);
    // With checks, the rule lines below have the numbers.
    if (!c.rules) lines.push(...observedChange(c).map((line) => '    ' + line));
    if (c.configChanged || c.agentChanged) lines.push('    WARNING agent or configuration changed');
    if (c.evaluatorChanged) lines.push('    WARNING judge, criterion or task changed');
    for (const rule of c.rules ?? [])
      lines.push(
        '    ' +
          rule.status.toUpperCase() +
          ' ' +
          rule.rule +
          ': baseline ' +
          (rule.baseline === null ? '?' : readable(rule.baseline)) +
          ', observed ' +
          (rule.observed === null ? '?' : readable(rule.observed)) +
          ', threshold ' +
          rule.threshold +
          ' ' +
          rule.units +
          (rule.reason ? ' (' + rule.reason + ')' : ''),
      );
  }
  return lines;
}
/** The run budget: what the run used of it, then what it stopped. */
function runBudgetLines({ modelCalls, cost, limit, blocked, reason }: NonNullable<RunReport['runBudget']>): string[] {
  const spent = cost === null ? 'unknown' : readable(cost);
  const used = [
    limit.modelCalls === undefined
      ? plural(modelCalls, 'model call')
      : modelCalls + ' of ' + plural(limit.modelCalls, 'model call'),
    'cost ' + spent + (limit.cost === undefined ? '' : (cost === null ? ', limit ' : ' of ') + readable(limit.cost)),
  ];
  return [
    'Run budget: ' + used.join(', '),
    ...(blocked ? ['  blocked ' + plural(blocked, 'call') + ': ' + reason] : []),
  ];
}
/** "5 tests: 3 passed, 1 failed, 1 inconclusive (1.2 s)", leaving out zero counts. */
export function runSummary(run: { cases: readonly Pick<CaseReport, 'verdict'>[] }, durationMs?: number) {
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
  const leftOut = options.verbose ? undefined : options.leftOut;
  for (const c of run.cases) if (!leftOut?.has(c)) lines.push(...caseLines(c, options));
  if (leftOut?.size)
    lines.push(
      `SKIP ${plural(leftOut.size, 'test')} that -t left out. --verbose lists ${leftOut.size === 1 ? 'it' : 'them'}.`,
    );
  lines.push(...baselineLines(run, options));
  const summary = runSummary(run, options.durationMs);
  if (summary) lines.push('', summary);
  return lines.join('\n');
}
