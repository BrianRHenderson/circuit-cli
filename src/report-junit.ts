// The JUnit reporter, for CI systems that show test results. Each test has its time and the same short
// text as the terminal: counts, causes and evidence paths. The JSON report has the full data.
import type { CaseReport, RuleDecision, RunReport } from './run-report.js';
import { caseLines } from './report-terminal.js';

function xml(value: string) {
  return value
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
function element(name: string, attributes: Record<string, string | number | undefined>, ...children: string[]) {
  const shown = Object.entries(attributes).flatMap(([key, value]) =>
    value === undefined ? [] : [` ${key}="${xml(String(value))}"`],
  );
  return `<${name}${shown.join('')}>${children.join('')}</${name}>`;
}
const output = (text: string) => element('system-out', {}, xml(text));
const seconds = (ms: number) => (ms / 1000).toFixed(3);

function testCase(c: CaseReport) {
  const tag = { error: 'error', fail: 'failure', pass: undefined, inconclusive: 'skipped', skip: 'skipped' }[c.verdict];
  const message = [...(c.report?.configurationErrors ?? []).map((d) => d.message), c.message]
    .filter(Boolean)
    .join('\n');
  return element(
    'testcase',
    {
      name: c.name,
      classname: c.location,
      time: c.durationMs === undefined ? undefined : seconds(c.durationMs),
      status: c.verdict,
    },
    tag ? element(tag, { type: c.verdict }, xml(message)) : '',
    c.report ? output(caseLines(c).join('\n')) : '',
  );
}
function ruleCase(id: string, rule: RuleDecision) {
  const details = JSON.stringify(rule);
  const body =
    rule.status === 'fail'
      ? element('failure', { type: 'baseline' }, xml(details))
      : rule.status === 'inconclusive'
        ? element('skipped', { type: 'inconclusive' }, xml(details))
        : '';
  return element(
    'testcase',
    { name: id + ' - ' + rule.rule, classname: 'Baseline comparison', status: rule.status },
    body,
    output(details),
  );
}

export function junit(run: RunReport) {
  const rules = (run.comparison ?? []).flatMap((c) => (c.rules ?? []).map((rule) => ({ id: c.id, rule })));
  const count = (...verdicts: CaseReport['verdict'][]) => run.cases.filter((c) => verdicts.includes(c.verdict)).length;
  const countRules = (status: RuleDecision['status']) => rules.filter(({ rule }) => rule.status === status).length;
  const suite = element(
    'testsuite',
    {
      name: 'Circuit',
      tests: run.cases.length + rules.length + run.errors.length,
      errors: run.errors.length + count('error'),
      failures: count('fail') + countRules('fail'),
      skipped: count('skip', 'inconclusive') + countRules('inconclusive'),
      time: run.durationMs === undefined ? undefined : seconds(run.durationMs),
    },
    ...run.cases.map(testCase),
    ...rules.map(({ id, rule }) => ruleCase(id, rule)),
    ...run.errors.map((e) => element('testcase', { name: 'infrastructure' }, element('error', {}, xml(e)))),
    run.runBudget ? output(JSON.stringify(run.runBudget)) : '',
  );
  return '<?xml version="1.0" encoding="UTF-8"?>' + suite;
}
