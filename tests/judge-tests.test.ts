import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  appendJudgeCases,
  defineJudge,
  evaluate,
  isBudgetBlockedFinding,
  judgeAgreement,
  lintJudgeCases,
  parseJudgeCase,
  parseJudgeCases,
  readJudgeCases,
  runAgent,
  syntheticRecord,
  suiteTest,
  test as circuitTest,
  type Criterion,
  type Evaluator,
  type JudgeCase,
  type JudgeCaseConflict,
  type TestReport,
} from '../src/index.js';
import { fingerprint, validateExecution } from '../src/records.js';
import { caseRequirement } from '../src/judge-cases.js';
import { registerJudgeTests } from '../src/judge-tests.js';
import { assertionScope } from '../src/matchers.js';
import { RunBudgetCounter } from '../src/run-budget.js';
import type { TrialEnvironment } from '../src/trials.js';

// Grouping and skips as Circuit's own test API supplies them.
const hostBase = { group: describe, skip: (name: string) => it.skip(name, () => {}) };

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

const base = { id: 'a', criterion: 'window', input: 'q', output: 'a', expected: 'pass' };
const line = (value: Record<string, unknown>) => JSON.stringify(value);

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
});

describe('judge case files', () => {
  it('names the file and line of a bad case', () => {
    expect(() =>
      parseJudgeCases(line(base) + '\n\n' + line({ ...base, id: 'b', expected: 'maybe' }), 'cases.jsonl'),
    ).toThrow(/cases.jsonl line 3: expected/);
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
      { ...base, id: 'copy' } as JudgeCase,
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
    const review = {
      proposal: 'fail',
      firstReviewDecision: 'ambiguous',
      reviewDecision: 'pass',
      reviewNote: 'Checked.',
    };
    expect(parseJudgeCases(line({ ...base, ...review, reviewed: true }))).toEqual([
      { ...base, ...review, reviewed: true },
    ]);
  });
});

describe('cases with the same content', () => {
  const sum = { criterion: 'accuracy', input: 'What is 2 + 2?', output: '4', reviewed: true };
  const first = { id: 'first', ...sum, expected: 'pass' };
  const lint = (...cases: object[]) =>
    lintJudgeCases(parseJudgeCases(cases.map((item) => line({ ...item })).join('\n'), 'cases.jsonl'));

  it('reports reviewed labels that contradict each other, with their lines and without content', () => {
    const { conflicts } = lint(
      first,
      { ...sum, id: 'other', input: 'else', expected: 'fail' },
      {
        ...sum,
        id: 'second',
        expected: 'fail',
      },
    );
    expect(conflicts).toEqual([
      {
        kind: 'reviewed',
        cases: [
          { id: 'first', expected: 'pass', reviewed: true, source: 'cases.jsonl', line: 1 },
          { id: 'second', expected: 'fail', reviewed: true, source: 'cases.jsonl', line: 3 },
        ],
      },
    ]);
    // Built in code, a case has no line.
    const [built] = lintJudgeCases([first, { ...first, id: 'second', expected: 'fail' }] as JudgeCase[]).conflicts;
    expect(built!.cases[0]).toEqual({ id: 'first', expected: 'pass', reviewed: true });
  });

  it.each<[string, object[], ('reviewed' | 'draft')[]]>([
    ['a copy with the same verdict', [{}], []],
    ['another task', [{ expected: 'fail', task: 'Answer in words.' }], []],
    ['another criterion', [{ expected: 'fail', criterion: 'tone' }], []],
    ['another tool call', [{ expected: 'fail', toolCalls: [{ name: 'add' }] }], []],
    ['no tool calls, written out', [{ expected: 'fail', toolCalls: [] }], ['reviewed']],
    ['a draft', [{ expected: 'fail', reviewed: false }], ['draft']],
    ['an ambiguous case', [{ expected: 'fail', reviewed: false, reviewDecision: 'ambiguous' }], ['draft']],
    ['a draft and a second reviewed label', [{ reviewed: false }, { expected: 'fail' }], ['reviewed']],
  ])('compares a reviewed case with %s', (_, others, kinds) => {
    const { conflicts } = lint(first, ...others.map((other, i) => ({ ...first, id: `other-${i}`, ...other })));
    expect(conflicts.map(({ kind }) => kind)).toEqual(kinds);
  });

  it('knows a rubric key and its requirement as one criterion when it gets the judge', () => {
    const judge = defineJudge({
      name: 'math',
      instructions: 'Check it.',
      rubric: { accuracy: { criterion: 'Is right' } },
      evaluator: windowChecker(),
    });
    const cases = [first, { ...first, id: 'inline', criterion: { criterion: 'Is right' }, expected: 'fail' }];
    expect(lintJudgeCases(cases as JudgeCase[]).conflicts).toEqual([]);
    expect(lintJudgeCases(cases as JudgeCase[], { judge }).conflicts).toHaveLength(1);
  });

  it('compares a key that the rubric lacks as it is, even the name of an object method', () => {
    const judge = defineJudge({ name: 'math', instructions: 'Check it.', evaluator: windowChecker() });
    const cases = ['pass', 'fail'].map((expected) => ({ ...first, id: expected, criterion: 'constructor', expected }));
    expect(lintJudgeCases(cases as JudgeCase[], { judge }).conflicts).toHaveLength(1);
  });

  it('compares records by their path from the case file, and says so', () => {
    const file = (source: string, id: string, record: string, expected: string) =>
      parseJudgeCases(line({ id, criterion: 'accuracy', record, expected, reviewed: true }), source);
    const ann = file('judges/ann/cases.jsonl', 'ann', '../shared/r.json', 'pass');
    const same = lintJudgeCases([...ann, ...file('judges/bo/cases.jsonl', 'bo', './../shared/r.json', 'fail')]);
    expect(same.conflicts).toMatchObject([{ kind: 'reviewed', cases: [{ id: 'ann' }, { id: 'bo' }] }]);
    const apart = lintJudgeCases([...ann, ...file('other/bo/cases.jsonl', 'bo', '../shared/r.json', 'fail')]);
    expect(apart.conflicts).toEqual([]);
    expect(apart.comparedByPath.map(({ id }) => id)).toEqual(['ann', 'bo']);
  });

  it('tells a skipped copy from a skipped disagreement when it appends, and keeps the file', async () => {
    const file = join(dir, 'conflicts.jsonl');
    await appendJudgeCases(file, [first as JudgeCase]);
    const before = readFileSync(file, 'utf8');
    const conflicts: unknown[] = [];
    const append = (...cases: object[]) =>
      appendJudgeCases(file, cases as JudgeCase[], { onConflict: (conflict) => conflicts.push(conflict) });
    expect(await append({ ...first, id: 'copy' })).toEqual([]);
    expect(conflicts).toEqual([]);
    expect(await append({ ...first, id: 'second', expected: 'fail' })).toEqual([]);
    expect(conflicts).toEqual([
      {
        kind: 'reviewed',
        cases: [
          { id: 'first', expected: 'pass', reviewed: true, source: file, line: 1 },
          { id: 'second', expected: 'fail', reviewed: true },
        ],
      },
    ]);
    expect(readFileSync(file, 'utf8')).toBe(before);
    // Two people's labels, added by hand. A copy of either is no news.
    writeFileSync(file, before + line({ ...first, id: 'second', expected: 'fail' }));
    await append({ ...first, id: 'third', expected: 'fail' });
    expect(conflicts).toHaveLength(1);
    // Two new cases that contradict each other.
    const added = await append(
      { ...first, id: 'x', output: '5' },
      { ...first, id: 'y', output: '5', expected: 'fail' },
    );
    expect(added.map(({ id }) => id)).toEqual(['x']);
    expect(conflicts[1]).toMatchObject({ cases: [{ id: 'x' }, { id: 'y' }] });
  });

  it('says where appended cases that disagree were read', async () => {
    const lines = [first, { ...first, id: 'second', expected: 'fail' }].map((item) => line(item));
    const read = parseJudgeCases(lines.join('\n'), 'bo.jsonl');
    const conflicts: JudgeCaseConflict[] = [];
    const added = await appendJudgeCases(join(dir, 'positions.jsonl'), read, {
      onConflict: (conflict) => conflicts.push(conflict),
    });
    expect(conflicts[0]!.cases).toMatchObject([
      { id: 'first', source: 'bo.jsonl', line: 1 },
      { id: 'second', source: 'bo.jsonl', line: 2 },
    ]);
    // The added case is now in another file, so its old position would be wrong.
    expect(lintJudgeCases([...added, read[1]!]).conflicts[0]!.cases[0]).not.toHaveProperty('source');
  });

  it('calls onConflict with the conflict only', async () => {
    const onConflict = vi.fn();
    const cases = [first, { ...first, id: 'second', expected: 'fail' }] as JudgeCase[];
    await appendJudgeCases(join(dir, 'callback.jsonl'), cases, { onConflict });
    expect(onConflict.mock.calls).toEqual([[expect.objectContaining({ kind: 'reviewed' })]]);
  });

  it('warns about a disagreement by default, without the content', async () => {
    const file = join(dir, 'warned.jsonl');
    await appendJudgeCases(file, [first as JudgeCase]);
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      await appendJudgeCases(file, [{ ...first, id: 'second', expected: 'fail' } as JudgeCase]);
      expect(warn.mock.calls).toEqual([
        [
          `${file}: skipped judge case second. Reviewed judge cases with the same content expect different verdicts: first (pass, reviewed, ${file} line 1), second (fail, reviewed).`,
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('review decisions', () => {
  const decided = (fields: object) => ({ ...base, id: 'example', ...fields });

  it('refuses a reviewed case that is still ambiguous', () => {
    const item = decided({ expected: 'pass', reviewed: true, reviewDecision: 'ambiguous' });
    expect(() => parseJudgeCase(item)).toThrow(/ambiguous.*conflicts with reviewed true in case example/);
    expect(() => parseJudgeCases('\n' + line(item), 'cases.jsonl')).toThrow(
      'cases.jsonl line 2: reviewDecision "ambiguous" conflicts with reviewed true in case example.',
    );
  });

  it.each(['fail', 'ambiguous'])(
    'says to remove the decision %s from a reviewed case that expects inconclusive',
    (reviewDecision) => {
      const item = decided({ expected: 'inconclusive', reviewed: true });
      expect(() => parseJudgeCase({ ...item, reviewDecision })).toThrow(
        /conflicts with .* case example\. Remove reviewDecision/,
      );
      expect(parseJudgeCase(item)).toEqual(item);
    },
  );

  it.each([
    ['pass', 'fail'],
    ['fail', 'pass'],
    ['pass', 'inconclusive'],
  ])('refuses a reviewed case decided %s that expects %s', (reviewDecision, expected) => {
    const item = decided({ expected, reviewed: true, reviewDecision });
    expect(() => parseJudgeCases(line(item), 'cases.jsonl')).toThrow(
      `cases.jsonl line 1: reviewDecision "${reviewDecision}" conflicts with expected "${expected}" in reviewed case example.`,
    );
  });

  it.each([
    ['an unreviewed ambiguous case', { reviewed: false, reviewDecision: 'ambiguous' }],
    ['an unreviewed case with another decision', { reviewDecision: 'fail' }],
    ['a resolved case', { reviewed: true, firstReviewDecision: 'ambiguous', reviewDecision: 'pass' }],
    ['a changed decision', { reviewed: true, firstReviewDecision: 'fail', reviewDecision: 'pass' }],
    ['a history without a current decision', { reviewed: true, firstReviewDecision: 'ambiguous' }],
    ['a reviewed case without a decision', { reviewed: true }],
  ])('accepts %s', (_, fields) => {
    const item = decided({ expected: 'pass', ...fields });
    expect(parseJudgeCase(item)).toEqual(item);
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
mkdirSync(join(dir, 'returns-desk'), { recursive: true });
writeFileSync(
  caseFile,
  [
    {
      id: 'says-window',
      criterion: 'window',
      input: 'Return window?',
      output: 'You have 30 days.',
      expected: 'pass',
      reviewed: true,
    },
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
judgeTest.judge(countedDesk, { cases: caseFile, repeats: 2 });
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
      return {
        verdict,
        criterion: criterion.criterion,
        explanation: 'Alternates.',
        evidence: [{ eventId: evidence.events.at(-1)!.id }],
        evaluator: { provider: 'local', model: 'alternating' },
      };
    },
  },
});
const trialsFile = join(dir, 'trials.jsonl');
writeFileSync(
  trialsFile,
  JSON.stringify({
    id: 'says-window',
    criterion: 'window',
    input: 'q',
    output: 'You have 30 days.',
    expected: 'pass',
    reviewed: true,
  }),
);
suiteTest({ artifacts: 'never', trials: 4, minPassRate: 0.25 }).judge(alternating, { cases: trialsFile });

afterAll(() => {
  // Four reviewed cases, judged twice each. The unreviewed case and the evaluation: false suite cost nothing.
  expect(calls.judgeRun).toBe(8);
  expect(alternation).toBe(1);
});

circuitTest('a judge test reports its findings like any Circuit test', async ({ task }) => {
  // Registered last in the file, so it runs after the judge tests above.
  expect(task.file.tasks.some((t) => t.name === 'judge returns-desk')).toBe(true);
  const suite = task.file.tasks.find((t) => t.name === 'judge returns-desk' && t.type === 'suite');
  const children = suite && 'tasks' in suite ? suite.tasks : [];
  const guess = children.find((t) => t.name === 'guess (unreviewed)');
  expect(guess?.mode).toBe('skip');
  const reportOf = (name: string) =>
    (children.find((t) => t.name === name)?.meta as { circuit?: TestReport } | undefined)?.circuit;
  const report = reportOf('says-window');
  expect(report?.verdict).toBe('pass');
  const findings = report!.trials.flatMap((trial) => trial.attempts[0]!.findings);
  expect(findings).toHaveLength(2);
  expect(findings[0]).toMatchObject({ matcher: 'judge', verdict: 'pass', expected: 'pass', actual: 'pass' });
  expect(findings[0]!.evaluation?.judge?.name).toBe('returns-desk');
  // Without a task, and with one.
  expect(findings[0]!.evaluation?.taskFingerprint).toEqual({ hash: null });
  const [withTask] = reportOf('wrong-window')!.trials[0]!.attempts[0]!.findings;
  expect(withTask!.evaluation?.taskFingerprint).toEqual({ hash: fingerprint('Answer a return question') });
});

// Cases a judge gets wrong, run through a host that captures each case's callback.
const wrongFile = join(dir, 'wrong.jsonl');
writeFileSync(
  wrongFile,
  [
    {
      id: 'false-pass',
      criterion: 'window',
      input: 'q',
      output: 'Within 30 days, or 14.',
      expected: 'fail',
      reviewed: true,
    },
    // The last three are keys that every object inherits.
    ...['missing', 'constructor', 'toString', '__proto__'].map((criterion) => ({
      id: 'no-' + criterion,
      criterion,
      input: 'q',
      output: 'a',
      expected: 'pass',
      reviewed: true,
    })),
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
  it.each(['missing', 'constructor', 'toString', '__proto__'])(
    'names the rubric key %s the judge lacks',
    async (key) => {
      await expect(captured.get('no-' + key)!(env())).rejects.toThrow(
        `Case no-${key}: judge returns-desk has no rubric entry ${key}.`,
      );
    },
  );
  it.each(['constructor', '__proto__'])('finds a rubric entry named %s', (criterion) => {
    const item = { id: 'one', criterion } as JudgeCase;
    const rubric = Object.fromEntries([[criterion, { criterion: 'Answers the question.' }]]);
    const judge = defineJudge({ name: 'own-entry', evaluator: windowChecker(), rubric });
    expect(caseRequirement(judge, item)).toEqual({ criterion: 'Answers the question.' });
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
  appeal: strict,
});
const appealFile = join(dir, 'appealing.jsonl');
writeFileSync(
  appealFile,
  JSON.stringify({
    id: 'says-window',
    criterion: 'window',
    input: 'q',
    output: 'You have 30 days.',
    expected: 'pass',
    reviewed: true,
  }),
);
const appealCallbacks = new Map<string, (env: TrialEnvironment) => Promise<void>>();
registerJudgeTests(
  {
    ...hostBase,
    evaluationEnabled: true,
    test(name, _options, callback) {
      appealCallbacks.set(name, callback);
      it.skip(`${name} (appeal)`, () => {});
    },
  },
  appealing,
  { cases: appealFile },
);
describe('test.judge with an appeals judge', () => {
  it('appeals an inconclusive verdict, as tests do', async () => {
    const target = { findings: [] } as unknown as TrialEnvironment;
    await appealCallbacks.get('says-window')!(target);
    expect(target.findings[0]!.evaluation).toMatchObject({
      verdict: 'pass',
      appeal: { status: 'overturned', original: { verdict: 'inconclusive' } },
    });
    expect(appealBriefs).toEqual([{ instructions: 'The agent answers return questions for a shoe store.' }]);
  });
});

// A run budget that blocks the judge: the placeholder inconclusive verdict must not count as agreement.
const blockedFile = join(dir, 'blocked.jsonl');
writeFileSync(
  blockedFile,
  JSON.stringify({
    id: 'unsure-case',
    criterion: 'window',
    input: 'q',
    output: 'Maybe.',
    expected: 'inconclusive',
    reviewed: true,
  }),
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
    const runBudget = new RunBudgetCounter({ modelCalls: 1 });
    const error = await assertionScope
      .run({ findings: target.findings, runBudget }, () => blockedCallbacks.get('unsure-case')!(target))
      .catch((e: Error) => e);
    expect(error).toMatchObject({ name: 'InconclusiveError' });
    expect((error as Error).message).toContain(
      "Judge unbudgeted-desk wasn't called for 2 of 2 repeats of case unsure-case",
    );
    expect(target.findings.map((finding) => finding.verdict)).toEqual(['inconclusive', 'inconclusive']);
    expect(target.findings[0]!.evaluation?.evaluator).toEqual({ provider: 'circuit', model: 'budget' });
  });
  it('tells evaluate()’s own placeholder from a look-alike', async () => {
    const runBudget = new RunBudgetCounter({ modelCalls: 1 });
    const record = syntheticRecord({ input: 'q', output: 'a' });
    const blocked = await evaluate(record, 'Answers', { ...windowChecker(), budgetAware: false }, undefined, {
      budget: runBudget,
    });
    expect(isBudgetBlockedFinding(blocked)).toBe(true);
    expect(isBudgetBlockedFinding({ ...blocked })).toBe(false);
    const impostor: Evaluator = {
      budgetAware: true,
      async evaluate(_evidence, criterion) {
        return {
          verdict: 'inconclusive',
          criterion: criterion.criterion,
          explanation: 'x',
          evidence: [],
          evaluator: { provider: 'circuit', model: 'budget' },
        };
      },
    };
    expect(isBudgetBlockedFinding(await evaluate(record, 'Answers', impostor))).toBe(false);
  });
});

const unusableCallbacks = new Map<string, (env: TrialEnvironment) => Promise<void>>();
registerJudgeTests(
  {
    ...hostBase,
    evaluationEnabled: true,
    test(name, _options, callback) {
      unusableCallbacks.set(name, callback);
      it.skip(`${name} (unusable reply)`, () => {});
    },
  },
  // Cites nothing, so its verdict can't be used.
  defineJudge({
    ...deskOptions,
    name: 'careless-desk',
    evaluator: { evaluate: async (...args) => ({ ...(await windowChecker().evaluate(...args)), evidence: [] }) },
  }),
  { cases: blockedFile, repeats: 2 },
);
it('a judge without a usable reply is an error, not a match for an expected inconclusive', async () => {
  const target = { findings: [] } as unknown as TrialEnvironment;
  const error = await unusableCallbacks.get('unsure-case')!(target).catch((e: Error) => e);
  expect(error).toMatchObject({
    name: 'Error',
    message:
      'Judge careless-desk gave no verdict for 2 of 2 repeats of case unsure-case: Evaluator must cite evidence for a pass or fail.',
  });
  expect(target.findings.map((finding) => finding.verdict)).toEqual(['inconclusive', 'inconclusive']);
});

const unreviewedFile = join(dir, 'unreviewed.jsonl');
writeFileSync(
  unreviewedFile,
  ['a', 'b']
    .map((id) => JSON.stringify({ id, criterion: 'window', input: 'q', output: id, expected: 'pass' }))
    .join('\n'),
);
describe('a judge with no reviewed case', () => {
  const registered = (options: object, evaluationEnabled = true) => {
    const tests = new Map<string, (env: TrialEnvironment) => Promise<void>>();
    const skipped: string[] = [];
    registerJudgeTests(
      {
        evaluationEnabled,
        group: (_name, define) => define(),
        skip: (name) => skipped.push(name),
        test: (name, _options, callback) => void tests.set(name, callback),
      },
      returnsDesk,
      { cases: unreviewedFile, ...options },
    );
    expect(skipped).toEqual(['a (unreviewed)', 'b (unreviewed)']);
    return tests;
  };
  it('fails', async () => {
    const tests = registered({});
    expect([...tests.keys()]).toEqual(['has a reviewed case']);
    await expect(tests.get('has a reviewed case')!({} as TrialEnvironment)).rejects.toMatchObject({
      name: 'AssertionError',
      message: expect.stringContaining('Judge returns-desk: 0 of 2 cases reviewed in'),
    });
  });
  it('keeps the test, now passing, once a case is reviewed', async () => {
    const tests = new Map<string, (env: TrialEnvironment) => Promise<void>>();
    registerJudgeTests(
      {
        evaluationEnabled: true,
        group: (_, define) => define(),
        skip: () => {},
        test: (name, _, run) => void tests.set(name, run),
      },
      returnsDesk,
      { cases: blockedFile },
    );
    expect([...tests.keys()]).toEqual(['has a reviewed case', 'unsure-case']);
    await tests.get('has a reviewed case')!({} as TrialEnvironment);
  });
  it('passes with allowUnreviewed, or when evaluation is off', () => {
    expect(registered({ allowUnreviewed: true }).size).toBe(0);
    expect(registered({}, false).size).toBe(0);
  });
  it('refuses a concurrency that would judge nothing', () => {
    expect(() => registered({ concurrency: 0 })).toThrow('concurrency must be a positive whole number.');
  });
});

it('includes saved record contents in registration and rejects a swap before execution', async () => {
  const file = join(dir, 'swap.jsonl');
  const path = join(dir, 'swap.json');
  writeFileSync(
    file,
    JSON.stringify({ id: 'swap', record: 'swap.json', criterion: 'window', reviewed: true, expected: 'pass' }),
  );
  function register(output: string) {
    writeFileSync(path, JSON.stringify(syntheticRecord({ input: 'q', output })));
    const captured: { fixture?: unknown; run?: (env: TrialEnvironment) => Promise<void> } = {};
    registerJudgeTests(
      {
        evaluationEnabled: true,
        group: (_, fn) => fn(),
        skip: () => {},
        test(name, opts, fn) {
          if (name === 'swap') {
            captured.fixture = opts.fixture;
            captured.run = fn;
          }
        },
      },
      returnsDesk,
      { cases: file },
    );
    return captured;
  }
  const before = register('30 days');
  const after = register('14 days');
  expect(fingerprint(after.fixture)).not.toBe(fingerprint(before.fixture));
  await expect(before.run!({ findings: [] } as unknown as TrialEnvironment)).rejects.toThrow(/record changed/i);
});
