import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  appealEffects,
  appendJudgeCases,
  defineJudge,
  evaluate,
  isBudgetBlockedFinding,
  judgeAgreement,
  parseCalibrationReport,
  parseJudgeCases,
  readJudgeCases,
  runAgent,
  syntheticRecord,
  suiteTest,
  test as circuitTest,
  type Criterion,
  type Evaluator,
  type JudgeCase,
  type TestReport,
} from '../src/index.js';
import { validateExecution } from '../src/records.js';
import { registerJudgeTests } from '../src/judge-tests.js';
import { assertionScope } from '../src/matchers.js';
import type { TrialEnvironment } from '../src/trials.js';

// Grouping, skips and after-all hooks as Circuit's own test API supplies them.
const hostBase = { group: describe, skip: (name: string) => it.skip(name, () => {}), afterAll };

const dir = mkdtempSync(join(tmpdir(), 'circuit-judge-tests-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Passes any output that mentions 30 days, and fails the rest. Counts its calls in `calls`. */
const calls = { judgeRun: 0 };
const windowChecker = (counter?: keyof typeof calls): Evaluator => ({
  budgetAware: true,
  async evaluate(evidence, criterion: Criterion) {
    if (counter) calls[counter]++;
    const output = JSON.stringify(evidence.output ?? '');
    return {
      verdict: output.includes('30 days') ? 'pass' : 'fail',
      criterion: criterion.criterion,
      explanation: 'Checked the answer.',
      evidence: [{ eventId: evidence.events.at(-1)!.id }],
      evaluator: { provider: 'local', model: 'window-checker' },
    };
  },
});
const deskOptions = {
  name: 'returns-desk',
  instructions: 'The agent answers return questions for a shoe store.',
  rubric: {
    window: { criterion: 'States the 30-day return window', critical: true },
  },
};
const returnsDesk = defineJudge({ ...deskOptions, evaluator: windowChecker() });
const countedDesk = defineJudge({ ...deskOptions, evaluator: windowChecker('judgeRun') });

describe('syntheticRecord', () => {
  it('builds the same valid record every time', () => {
    const options = {
      id: 'late-refund.1',
      input: 'Can I return these?',
      output: 'Yes, within 30 days.',
      toolCalls: [
        { name: 'lookupOrder', input: { id: 7 }, result: { days: 12 } },
        { name: 'refund', input: { id: 7 }, error: 'Refunds are paused' },
      ],
    };
    const record = syntheticRecord(options);
    expect(validateExecution(record)).toEqual(record);
    expect(syntheticRecord(options)).toEqual(record);
    expect(record.events.map((event) => event.type)).toEqual([
      'agent.started',
      'tool.requested',
      'tool.started',
      'tool.succeeded',
      'tool.requested',
      'tool.started',
      'tool.failed',
      'agent.completed',
    ]);
    expect(record.metrics.toolCalls).toBe(2);
    expect(record.output).toBe('Yes, within 30 days.');
  });

  it('rejects a bad ID or a missing output', () => {
    expect(() => syntheticRecord({ id: 'has space', input: 'a', output: 'b' })).toThrow(/synthetic record ID/);
    expect(() => syntheticRecord({ input: 'a', output: undefined })).toThrow(/input and an output/);
  });

  it('works as evidence for a judge', async () => {
    const finding = await evaluate(
      syntheticRecord({ input: 'Return window?', output: 'You have 30 days.' }),
      returnsDesk.rubric.window,
      returnsDesk,
    );
    expect(finding.verdict).toBe('pass');
    expect(finding.judge?.name).toBe('returns-desk');
  });
});

describe('judge case files', () => {
  const line = (value: Record<string, unknown>) => JSON.stringify(value);
  const base = { id: 'a', criterion: 'window', input: 'q', output: 'a', expected: 'pass' };

  it('names the file and line of a bad case', () => {
    expect(() => parseJudgeCases(line(base) + '\n\n' + line({ ...base, id: 'b', expected: 'maybe' }), 'cases.jsonl')).toThrow(
      /cases.jsonl line 3: expected/,
    );
    expect(() => parseJudgeCases(line(base) + '\n' + line(base))).toThrow(/line 2: duplicate case id a/);
    expect(() => parseJudgeCases('{not json')).toThrow(/line 1/);
  });

  it('takes either a short output or a record, not both', () => {
    expect(() => parseJudgeCases(line({ ...base, record: 'r.json' }))).toThrow(/either output/);
    expect(() => parseJudgeCases(line({ id: 'a', criterion: 'window', expected: 'pass' }))).toThrow(/either output/);
    expect(() => parseJudgeCases(line({ ...base, input: undefined }))).toThrow(/also needs input/);
    expect(() =>
      parseJudgeCases(line({ id: 'a', criterion: 'window', record: 'r.json', input: 'q', expected: 'pass' })),
    ).toThrow(/go with output/);
  });

  it('accepts an inline criterion and reads generator provider aliases as canonical names', () => {
    const [item] = parseJudgeCases(
      line({
        ...base,
        criterion: { criterion: 'Polite', passWhen: 'Says please' },
        origin: 'generated',
        generator: { provider: 'claude', model: 'm', promptHash: 'a'.repeat(64) },
      }),
    );
    expect(item!.criterion).toEqual({ criterion: 'Polite', passWhen: 'Says please' });
    expect(item!.generator?.provider).toBe('anthropic');
  });

  it('appends new cases, skips duplicates by content and leaves existing lines alone', async () => {
    const file = join(dir, 'append', 'cases.jsonl');
    const added = await appendJudgeCases(file, [base as JudgeCase]);
    expect(added).toHaveLength(1);
    // A hand-edited line keeps its own spacing and key order.
    writeFileSync(file, '{"output":"a", "id":"a","criterion":"window","input":"q","expected":"pass","reviewed":true}');
    const again = await appendJudgeCases(file, [
      { ...base, id: 'copy', expected: 'fail' } as JudgeCase,
      { ...base, id: 'b', output: 'other' } as JudgeCase,
    ]);
    expect(again.map((item) => item.id)).toEqual(['b']);
    const text = readFileSync(file, 'utf8').split('\n');
    expect(text[0]).toBe('{"output":"a", "id":"a","criterion":"window","input":"q","expected":"pass","reviewed":true}');
    expect(readJudgeCases(file).map((item) => item.id)).toEqual(['a', 'b']);
    await expect(appendJudgeCases(file, [{ ...base, id: 'b', output: 'new' } as JudgeCase])).rejects.toThrow(
      /already has a case with id b/,
    );
    // A generated ID clashes after someone edits that case's output: the new case gets a suffix.
    const generated = { ...base, origin: 'generated', reviewed: false } as JudgeCase;
    const [two] = await appendJudgeCases(file, [{ ...generated, id: 'b', output: 'newer' }]);
    const [three] = await appendJudgeCases(file, [{ ...generated, id: 'b', output: 'newest' }]);
    expect([two!.id, three!.id]).toEqual(['b-2', 'b-3']);
    expect(readJudgeCases(file).map((item) => item.id)).toEqual(['a', 'b', 'b-2', 'b-3']);
    // A suffix that makes the ID too long fails before anything is written.
    const long = { ...generated, id: 'g'.repeat(100) };
    await appendJudgeCases(file, [{ ...long, output: 'first' }]);
    const before = readFileSync(file, 'utf8');
    await expect(appendJudgeCases(file, [{ ...long, output: 'second' }])).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('reads files that circuit review wrote', () => {
    const review = { proposal: 'fail', firstReviewDecision: 'ambiguous', reviewDecision: 'pass', reviewNote: 'Checked.' };
    expect(parseJudgeCases(line({ ...base, ...review, reviewed: true }))).toEqual([{ ...base, ...review, reviewed: true }]);
  });
});

describe('judgeAgreement', () => {
  it('needs the share of matching verdicts', () => {
    expect(judgeAgreement(['pass', 'pass', 'fail'], 'pass', false, 0.6)).toMatchObject({ pass: true });
    expect(judgeAgreement(['pass', 'fail', 'fail'], 'pass', false, 0.6)).toMatchObject({ pass: false });
    expect(judgeAgreement(['inconclusive'], 'inconclusive', false, 1).pass).toBe(true);
  });
  it('fails a critical case on any false pass, whatever minAgreement is', () => {
    expect(judgeAgreement(['fail', 'fail', 'pass'], 'fail', true, 0.5)).toEqual({
      agreement: 2 / 3,
      criticalFalsePass: true,
      pass: false,
    });
    expect(judgeAgreement(['fail', 'fail', 'pass'], 'fail', false, 0.5).pass).toBe(true);
  });
});

describe('test.judge registration', () => {
  it('needs a judge and cases', () => {
    expect(() => circuitTest.judge({} as never)).toThrow(/needs a judge/);
    expect(() => circuitTest.judge(returnsDesk, { cases: join(dir, 'missing.jsonl') })).toThrow(
      /has no cases in .*missing.jsonl.*guide\/judge-tests#case-files/,
    );
    const file = join(dir, 'one.jsonl');
    writeFileSync(file, JSON.stringify({ id: 'a', criterion: 'window', input: 'q', output: 'a', expected: 'pass' }));
    expect(() => circuitTest.judge(returnsDesk, { cases: file, repeats: 0 })).toThrow(/repeats/);
    expect(() => circuitTest.judge(returnsDesk, { cases: file, minAgreement: 2 })).toThrow(/minAgreement/);
  });
});

// A real test.judge run over a case file with every kind of case.
const caseFile = join(dir, 'returns-desk', 'cases.jsonl');
const recording = await runAgent(() => 'Sorry, returns close after 14 days.', { input: 'Can I return these?' });
writeFileSync(join(dir, 'recording.json'), JSON.stringify(recording));
const reportFile = join(dir, 'calibration', 'returns-desk.json');
mkdirSync(join(dir, 'returns-desk'), { recursive: true });
writeFileSync(
  caseFile,
  [
    { id: 'says-window', criterion: 'window', input: 'Return window?', output: 'You have 30 days.', expected: 'pass', reviewed: true },
    {
      id: 'wrong-window',
      criterion: 'window',
      task: 'Answer a return question',
      input: 'Return window?',
      output: 'You have 14 days.',
      expected: 'fail',
      reviewed: true,
    },
    { id: 'from-recording', criterion: 'window', record: '../recording.json', expected: 'fail', reviewed: true },
    {
      id: 'inline',
      criterion: { criterion: 'Mentions the window' },
      input: 'q',
      output: 'Within 30 days.',
      expected: 'pass',
      reviewed: true,
    },
    { id: 'guess', criterion: 'window', input: 'q', output: '30 days', expected: 'pass', origin: 'generated' },
  ]
    .map((item) => JSON.stringify(item))
    .join('\n'),
);
const judgeTest = suiteTest({ artifacts: 'never' });
judgeTest.judge(countedDesk, { cases: caseFile, repeats: 2, calibrationReport: reportFile, evaluatorVersion: 'v1' });
suiteTest({ evaluation: false }).judge(countedDesk, { cases: caseFile });

// trials and minPassRate from the suite must not apply: one trial per case, decided by minAgreement.
let alternation = 0;
const alternating = defineJudge({
  ...deskOptions,
  name: 'alternating-desk',
  evaluator: {
    budgetAware: true,
    async evaluate(evidence, criterion) {
      const verdict = alternation++ % 2 === 0 ? 'pass' : 'fail';
      return { verdict, criterion: criterion.criterion, explanation: 'Alternates.', evidence: [{ eventId: evidence.events.at(-1)!.id }], evaluator: { provider: 'local', model: 'alternating' } };
    },
  },
});
const trialsFile = join(dir, 'trials.jsonl');
writeFileSync(
  trialsFile,
  JSON.stringify({ id: 'says-window', criterion: 'window', input: 'q', output: 'You have 30 days.', expected: 'pass', reviewed: true }),
);
const trialsReport = join(dir, 'calibration', 'trials.json');
suiteTest({ artifacts: 'never', trials: 4, minPassRate: 0.25 }).judge(alternating, {
  cases: trialsFile,
  calibrationReport: trialsReport,
  evaluatorVersion: 'v',
});

// The report is written after the cases, outside their scope, and must still use the suite's redaction.
const redactedFile = join(dir, 'redacted.jsonl');
writeFileSync(
  redactedFile,
  JSON.stringify({ id: 'says-window', criterion: 'window', input: 'q', output: 'You have 30 days.', expected: 'pass', reviewed: true }),
);
const redactedReport = join(dir, 'calibration', 'redacted.json');
suiteTest({ artifacts: 'never', redaction: { secrets: ['30-day'] } }).judge(
  defineJudge({ ...deskOptions, name: 'redacted-desk', evaluator: windowChecker() }),
  { cases: redactedFile, calibrationReport: redactedReport, evaluatorVersion: 'desk-30-day' },
);

afterAll(() => {
  // Four reviewed cases, judged twice each. The unreviewed case and the evaluation: false suite cost nothing.
  expect(calls.judgeRun).toBe(8);
  const report = parseCalibrationReport(readFileSync(reportFile, 'utf8'));
  expect(report.evaluatorVersion).toBe('v1');
  expect(report.rows.map((row) => [row.caseId, row.expected, row.results])).toEqual([
    ['says-window', 'pass', ['pass', 'pass']],
    ['wrong-window', 'fail', ['fail', 'fail']],
    ['from-recording', 'fail', ['fail', 'fail']],
    ['inline', 'pass', ['pass', 'pass']],
  ]);
  expect(report.rows[0]!.critical).toBe(true);
  expect(alternation).toBe(1);
  expect(parseCalibrationReport(readFileSync(trialsReport, 'utf8')).rows[0]!.results).toEqual(['pass']);
  const redacted = readFileSync(redactedReport, 'utf8');
  expect(redacted).not.toContain('30-day');
  expect(parseCalibrationReport(redacted).rows).toHaveLength(1);
});

circuitTest('a judge test reports its findings like any Circuit test', async ({ task }) => {
  // Registered last in the file, so it runs after the judge tests above.
  expect(task.file.tasks.some((t) => t.name === 'judge returns-desk')).toBe(true);
  const suite = task.file.tasks.find((t) => t.name === 'judge returns-desk' && t.type === 'suite');
  const children = suite && 'tasks' in suite ? suite.tasks : [];
  const guess = children.find((t) => t.name === 'guess (unreviewed)');
  expect(guess?.mode).toBe('skip');
  const says = children.find((t) => t.name === 'says-window');
  const report = (says?.meta as { circuit?: TestReport } | undefined)?.circuit;
  expect(report?.verdict).toBe('pass');
  const findings = report!.trials.flatMap((trial) => trial.findings);
  expect(findings).toHaveLength(2);
  expect(findings[0]).toMatchObject({ matcher: 'judge', verdict: 'pass', expected: 'pass', actual: 'pass' });
  expect(findings[0]!.evaluation?.judge?.name).toBe('returns-desk');
});

// Cases a judge gets wrong, run through a host that captures each case's callback.
const wrongFile = join(dir, 'wrong.jsonl');
writeFileSync(
  wrongFile,
  [
    { id: 'false-pass', criterion: 'window', input: 'q', output: 'Within 30 days, or 14.', expected: 'fail', reviewed: true },
    { id: 'no-entry', criterion: 'missing', input: 'q', output: 'a', expected: 'pass', reviewed: true },
  ]
    .map((item) => JSON.stringify(item))
    .join('\n'),
);
const captured = new Map<string, (env: TrialEnvironment) => Promise<void>>();
registerJudgeTests(
  {
    ...hostBase,
    evaluationEnabled: true,
    test(name, _options, callback) {
      captured.set(name, callback);
      it.skip(name, () => {}); // run by hand below
    },
  },
  returnsDesk,
  { cases: wrongFile },
);
describe('a judge that disagrees', () => {
  const env = () => ({ findings: [] }) as unknown as TrialEnvironment;
  it('fails a critical false pass as an assertion', async () => {
    const target = env();
    const error = await captured.get('false-pass')!(target).catch((e: Error) => e);
    expect(error).toMatchObject({ name: 'AssertionError' });
    expect((error as Error).message).toBe(
      'Judge returns-desk gave pass for case false-pass; expected fail. This critical case got a false pass.',
    );
    expect(target.findings[0]).toMatchObject({ matcher: 'judge', verdict: 'fail', expected: 'fail', actual: 'pass' });
  });
  it('names a rubric key the judge lacks', async () => {
    await expect(captured.get('no-entry')!(env())).rejects.toThrow('Case no-entry: judge returns-desk has no rubric entry missing.');
  });
});

// Appeal modes: the first judge can't decide, and the appeals judge checks the window.
const appealBriefs: unknown[] = [];
const unsure: Evaluator = {
  budgetAware: true,
  async evaluate(_evidence, criterion) {
    return {
      verdict: 'inconclusive',
      criterion: criterion.criterion,
      explanation: 'Not sure.',
      evidence: [],
      evaluator: { provider: 'local', model: 'unsure' },
    };
  },
};
const strict: Evaluator = {
  budgetAware: true,
  async evaluate(evidence, criterion, context) {
    appealBriefs.push(context?.brief);
    return windowChecker().evaluate(evidence, criterion, context);
  },
};
const appealing = defineJudge({
  ...deskOptions,
  name: 'appealing-desk',
  evaluator: unsure,
  appeal: { judge: strict },
  rubric: { window: { ...deskOptions.rubric.window, appealSample: { inconclusive: 1, pass: 1 } } },
});
const modeFile = join(dir, 'modes.jsonl');
writeFileSync(
  modeFile,
  JSON.stringify({ id: 'says-window', criterion: 'window', input: 'q', output: 'You have 30 days.', expected: 'pass', reviewed: true }),
);
function captureMode(appeal: 'pipeline' | 'off' | 'only') {
  const callbacks = new Map<string, (env: TrialEnvironment) => Promise<void>>();
  registerJudgeTests(
    {
      ...hostBase,
      evaluationEnabled: true,
      test(name, _options, callback) {
        callbacks.set(name, callback);
        it.skip(`${name} (${appeal})`, () => {});
      },
    },
    appealing,
    { cases: modeFile, appeal },
  );
  return (env: TrialEnvironment) => callbacks.get('says-window')!(env);
}
const modes = { pipeline: captureMode('pipeline'), off: captureMode('off'), only: captureMode('only') };
describe('test.judge appeal modes', () => {
  const env = () => ({ findings: [] }) as unknown as TrialEnvironment;
  it('pipeline runs appeals as tests do', async () => {
    const target = env();
    await modes.pipeline(target);
    expect(target.findings[0]!.evaluation).toMatchObject({
      verdict: 'pass',
      appeal: { status: 'overturned', original: { verdict: 'inconclusive' } },
    });
  });
  it('off tests the first judge alone, ignoring appealSample', async () => {
    const target = env();
    await expect(modes.off(target)).rejects.toThrow(
      'Judge appealing-desk (appeal: off) gave inconclusive for case says-window; expected pass. Agreement 0, needs 1.',
    );
    expect(target.findings[0]!.evaluation?.appeal).toBeUndefined();
  });
  it('only tests the appeals judge, with the first judge’s instructions', async () => {
    appealBriefs.length = 0;
    const target = env();
    await modes.only(target);
    expect(target.findings[0]!.evaluation).toMatchObject({ verdict: 'pass', evaluator: { model: 'window-checker' } });
    expect(target.findings[0]!.evaluation?.appeal).toBeUndefined();
    expect(appealBriefs).toEqual([{ instructions: 'The agent answers return questions for a shoe store.' }]);
  });
  it('rejects only without an appeals judge, and unknown modes', () => {
    expect(() => registerJudgeTests({ ...hostBase, evaluationEnabled: true, test() {} }, returnsDesk, { cases: modeFile, appeal: 'only' })).toThrow(
      "appeal: 'only' needs a judge with an appeals judge, and returns-desk has none.",
    );
    expect(() =>
      registerJudgeTests({ ...hostBase, evaluationEnabled: true, test() {} }, appealing, { cases: modeFile, appeal: 'sometimes' as never }),
    ).toThrow(/appeal must be one of pipeline, off, only/);
  });
  it('counts appeals that fixed or broke a verdict', () => {
    const finding = (verdict: 'pass' | 'fail', original: 'pass' | 'fail' | 'inconclusive', status = 'overturned') =>
      ({ verdict, appeal: { status, rate: 1, original: { verdict: original } } }) as never;
    expect(
      appealEffects([finding('pass', 'fail'), finding('fail', 'pass'), finding('pass', 'pass', 'upheld'), finding('fail', 'inconclusive')], 'pass'),
    ).toEqual({ fixed: 1, broke: 1 });
  });
});

// A run budget that blocks the judge: the placeholder inconclusive verdict must not count as agreement.
const blockedFile = join(dir, 'blocked.jsonl');
writeFileSync(
  blockedFile,
  JSON.stringify({ id: 'unsure-case', criterion: 'window', input: 'q', output: 'Maybe.', expected: 'inconclusive', reviewed: true }),
);
const blockedCallbacks = new Map<string, (env: TrialEnvironment) => Promise<void>>();
registerJudgeTests(
  {
    ...hostBase,
    evaluationEnabled: true,
    test(name, _options, callback) {
      blockedCallbacks.set(name, callback);
      it.skip(`${name} (budget)`, () => {});
    },
  },
  // Not budget-aware, so a run budget blocks it before any call.
  defineJudge({ ...deskOptions, name: 'unbudgeted-desk', evaluator: { ...windowChecker(), budgetAware: false } }),
  { cases: blockedFile, repeats: 2 },
);
describe('a judge the run budget blocks', () => {
  it('is inconclusive, not a match', async () => {
    const target = { findings: [] } as unknown as TrialEnvironment;
    const runBudget = { endpoint: { path: 'unused', token: 'unused' }, generation: 'g' } as never;
    const error = await assertionScope
      .run({ findings: target.findings, runBudget }, () => blockedCallbacks.get('unsure-case')!(target))
      .catch((e: Error) => e);
    expect(error).toMatchObject({ name: 'InconclusiveError' });
    expect((error as Error).message).toContain("Judge unbudgeted-desk wasn't called for 2 of 2 repeats of case unsure-case");
    expect(target.findings.map((finding) => finding.verdict)).toEqual(['inconclusive', 'inconclusive']);
    expect(target.findings[0]!.evaluation?.evaluator).toEqual({ provider: 'circuit', model: 'budget' });
  });
  it('tells evaluate()’s own placeholder from a look-alike', async () => {
    const runBudget = { endpoint: { path: 'unused', token: 'unused' }, generation: 'g' } as never;
    const record = syntheticRecord({ input: 'q', output: 'a' });
    const blocked = await evaluate(record, 'Answers', { ...windowChecker(), budgetAware: false }, undefined, runBudget);
    expect(isBudgetBlockedFinding(blocked)).toBe(true);
    expect(isBudgetBlockedFinding({ ...blocked })).toBe(false);
    const impostor: Evaluator = {
      budgetAware: true,
      async evaluate(_evidence, criterion) {
        return { verdict: 'inconclusive', criterion: criterion.criterion, explanation: 'x', evidence: [], evaluator: { provider: 'circuit', model: 'budget' } };
      },
    };
    expect(isBudgetBlockedFinding(await evaluate(record, 'Answers', impostor))).toBe(false);
  });
});
