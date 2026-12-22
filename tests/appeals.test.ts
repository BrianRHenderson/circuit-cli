import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startBudgetCoordinator, budgetRequest } from '../src/run-budget-ipc.js';
import { abortingCoordinator } from './support/aborting-coordinator.js';
import { baselineData, terminal, type RunReport } from '../src/report.js';
import {
  AppealError,
  defineConfig,
  defineJudge,
  evaluate,
  InfrastructureError,
  isInfrastructureError,
  runAgent,
  runTrials,
  suiteTest,
  type Criterion,
  type EvaluationContext,
  type EvaluationFinding,
  type Evaluator,
  type Finding,
  type TestReport,
} from '../src/index.js';
import { summarizeAppeals } from '../src/trials.js';

type Verdict = EvaluationFinding['verdict'];
const record = await runAgent(() => 'Returns are accepted within 30 days.', {
  input: 'What is the return window?',
});
afterEach(() => vi.restoreAllMocks());

/** An evaluator that answers each criterion with a fixed verdict and records what it was given. */
function scripted(model: string, verdict: Verdict | ((criterion: Criterion) => Verdict), budgeted = false) {
  const calls: { criterion: Criterion; context?: EvaluationContext }[] = [];
  const evaluator: Evaluator = {
    budgetAware: true,
    async evaluate(evidence, criterion, context) {
      calls.push({ criterion, context });
      if (budgeted) await context!.modelCall(async () => ({ value: null }));
      const v = typeof verdict === 'function' ? verdict(criterion) : verdict;
      return {
        verdict: v,
        criterion: criterion.criterion,
        explanation: `${model} says ${v}.`,
        evidence: v === 'inconclusive' ? [] : [{ eventId: evidence.events.at(-1)!.id }],
        evaluator: { provider: 'local', model },
        usage: { tokens: 10 },
      };
    },
  };
  return { evaluator, calls };
}

describe('appeals', () => {
  it('appeal only inconclusive verdicts, blind, with the same brief', async () => {
    const first = scripted('first', (c) => (c.criterion.startsWith('unsure') ? 'inconclusive' : 'fail'));
    const appeals = scripted('appeals', 'pass');
    const judge = defineJudge({
      name: 'support',
      evaluator: first.evaluator,
      instructions: 'The agent answers return questions.',
      appeal: appeals.evaluator,
    });
    expect(judge.appeal).toBe(appeals.evaluator);

    const failed = await evaluate(record, 'States the window', judge);
    expect(failed).toMatchObject({ verdict: 'fail', evaluator: { model: 'first' } });
    expect(failed.appeal).toBeUndefined();
    expect(appeals.calls).toHaveLength(0);

    const overturned = await evaluate(record, 'unsure: States the window', judge, undefined, {
      task: 'Tell the customer the return window.',
    });
    expect(appeals.calls).toHaveLength(1);
    expect(appeals.calls[0]!.criterion).toEqual({ criterion: 'unsure: States the window' });
    expect(appeals.calls[0]!.context!.brief).toEqual({
      task: 'Tell the customer the return window.',
      instructions: 'The agent answers return questions.',
    });
    expect(JSON.stringify(appeals.calls[0])).not.toContain('first says');
    expect(overturned).toMatchObject({
      verdict: 'pass',
      explanation: 'appeals says pass.',
      evaluator: { model: 'appeals' },
      judge: { name: 'support' },
      appeal: {
        status: 'overturned',
        original: {
          verdict: 'inconclusive',
          explanation: 'first says inconclusive.',
          evaluator: { model: 'first' },
        },
      },
    });
  });

  it('record an appeal that is inconclusive too as upheld', async () => {
    const judge = defineJudge({
      name: 'support',
      evaluator: scripted('first', 'inconclusive').evaluator,
      appeal: scripted('appeals', 'inconclusive').evaluator,
    });
    expect(await evaluate(record, 'Answers', judge)).toMatchObject({
      verdict: 'inconclusive',
      evaluator: { model: 'appeals' },
      appeal: { status: 'upheld', original: { verdict: 'inconclusive', evaluator: { model: 'first' } } },
    });
  });

  it('reject anything but an evaluator, and appeals of appeals', () => {
    const { evaluator } = scripted('first', 'pass');
    for (const appeal of [null, { judge: evaluator, sample: { pass: 1 } }])
      expect(() => defineJudge({ name: 'support', evaluator, appeal: appeal as never })).toThrow(
        'The appeal of judge support must be an evaluator or a judge.',
      );
    const appealing = defineJudge({ name: 'appealing', evaluator, appeal: evaluator });
    // @ts-expect-error A judge with its own appeal can't be an appeals judge.
    expect(() => defineJudge({ name: 'support', evaluator, appeal: appealing })).toThrow(
      "Judge support can't appeal to a judge that has its own appeal.",
    );
    const plainJudge = defineJudge({ name: 'strict', evaluator, instructions: 'Be strict.' });
    expect(() => defineJudge({ name: 'support', evaluator, appeal: plainJudge })).not.toThrow();
  });

  it('refuse the removed sample rates and maxAppeals', async () => {
    const { evaluator } = scripted('first', 'pass');
    const criterion = { criterion: 'Answers', appealSample: { pass: 1 } } as Criterion;
    await expect(evaluate(record, criterion, evaluator)).rejects.toThrow(/appealSample/);
    expect(() => defineConfig({ runBudget: { maxAppeals: 5 } as never })).toThrow(/maxAppeals/);
  });

  it('make the assertion an error when the appeals judge fails, keeping the first verdict', async () => {
    const down: Evaluator = {
      async evaluate() {
        throw new InfrastructureError('Evaluator request failed with HTTP 529');
      },
    };
    const judge = defineJudge({
      name: 'support',
      evaluator: scripted('first', 'inconclusive').evaluator,
      appeal: down,
    });
    const error = await evaluate(record, 'Answers', judge).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppealError);
    expect((error as AppealError).message).toBe(
      "The appeals judge failed, so the first verdict (inconclusive) can't count: Evaluator request failed with HTTP 529",
    );
    expect((error as AppealError).original.verdict).toBe('inconclusive');
    expect(isInfrastructureError(error)).toBe(true);

    const careless = scripted('appeals', 'pass');
    const lying: Evaluator = {
      async evaluate(evidence, criterion, context) {
        return {
          ...(await careless.evaluator.evaluate(evidence, criterion, context)),
          evidence: [{ eventId: 'fake' }],
        };
      },
    };
    await expect(
      evaluate(
        record,
        'Answers',
        defineJudge({
          name: 'x',
          evaluator: scripted('first', 'inconclusive').evaluator,
          appeal: lying,
        }),
      ),
    ).rejects.toThrow(/cited nonexistent evidence/);
  });

  it('let the first verdict stand when the run budget runs out', async () => {
    const coordinator = await startBudgetCoordinator({ evaluator: { modelCalls: 1 } });
    try {
      const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
      const judge = defineJudge({
        name: 'support',
        evaluator: scripted('first', 'inconclusive', true).evaluator,
        appeal: scripted('appeals', 'pass', true).evaluator,
      });
      const finding = await evaluate(record, 'Answers', judge, undefined, {
        budget: { endpoint: coordinator.endpoint, generation },
      });
      expect(finding).toMatchObject({
        verdict: 'inconclusive',
        evaluator: { model: 'first' },
        appeal: { status: 'skipped', reason: 'budget' },
      });
    } finally {
      await coordinator.close();
    }
  });

  it.each([
    ['after the first verdict', 'first', 'none'],
    ['while the appeals call is reserved', 'none', 'reserve'],
    ['before the appeals judge calls its model', 'appeals', 'none'],
  ])('make no appeals call once the trial ends %s', async (_, ender, action) => {
    const trial = new AbortController();
    const coordinator = await abortingCoordinator({ modelCalls: 5 }, action, trial);
    let calls = 0;
    try {
      const { endpoint, generation } = coordinator;
      const judgeFor = (name: string, verdict: Verdict): Evaluator => ({
        budgetAware: true,
        async evaluate(evidence, criterion, context) {
          if (ender === name) trial.abort(Error('trial over'));
          if (name === 'appeals')
            await context!.modelCall(async () => {
              calls++;
              return { value: null };
            });
          return scripted(name, verdict).evaluator.evaluate(evidence, criterion, context);
        },
      });
      const judge = defineJudge({
        name: 'support',
        evaluator: judgeFor('first', 'inconclusive'),
        appeal: judgeFor('appeals', 'pass'),
      });
      const error = await evaluate(record, 'Answers', judge, undefined, {
        signal: trial.signal,
        budget: { endpoint, generation },
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AppealError);
      expect((error as AppealError).cause).toBe(trial.signal.reason);
      expect(calls).toBe(0);
      expect(coordinator.snapshot().overall).toMatchObject({ calls: 0, pendingUnits: '0' });
    } finally {
      await coordinator.close();
    }
  });
});

describe('appeal reports', () => {
  const finding = (verdict: Verdict, appeal?: EvaluationFinding['appeal']): Finding => ({
    matcher: 'toMeetCriterion',
    verdict,
    negated: false,
    expected: 'Answers',
    actual: verdict,
    explanation: 'Checked.',
    evidenceIds: [],
    durationMs: 1,
    evaluation: {
      verdict,
      criterion: 'Answers',
      explanation: 'Checked.',
      evidence: [],
      evaluator: { provider: 'local', model: appeal && 'original' in appeal ? 'appeals' : 'first' },
      judge: { name: 'support', hash: 'a'.repeat(64) },
      usage: { tokens: 5, inputTokens: 3, outputTokens: 2, cachedTokens: 1, reasoningTokens: 0, cost: 0.02, source: 'provider' },
      ...(appeal ? { appeal } : {}),
    },
  });
  const original = (verdict: Verdict) => ({
    verdict,
    explanation: 'First.',
    evidence: [],
    evaluator: { provider: 'local', model: 'first' },
    usage: { tokens: 3, inputTokens: 2, outputTokens: 1, cost: 0.01, source: 'provider' as const },
  });

  it('count appeals and overturn rates, and include both calls in evaluator cost', async () => {
    const findings = [
      finding('pass', { status: 'overturned', original: original('inconclusive') }),
      finding('inconclusive', { status: 'upheld', original: original('inconclusive') }),
      finding('inconclusive', { status: 'skipped', reason: 'budget' }),
      finding('pass'),
    ];
    expect(summarizeAppeals(findings.map((f) => f.evaluation!))).toEqual({
      upheld: 1,
      overturned: 1,
      skipped: 1,
      overturnRate: 0.5,
      byJudge: { support: { appealed: 2, overturned: 1, overturnRate: 0.5 } },
    });

    const trial = await runTrials(() => {}, { trials: 1 });
    trial.trials[0]!.attempts[0]!.findings = findings;
    trial.trials[0]!.attempts[0]!.records = [record];
    trial.trials[0]!.attempts[0]!.verdict = 'fail';
    const { summarizeMetrics } = await import('../src/trials.js');
    const metrics = summarizeMetrics(trial.trials[0]!.attempts);
    expect(metrics.evaluator).toMatchObject({
      calls: 4, tokens: 26, cost: expect.closeTo(0.1, 10),
      inputTokens: 16, outputTokens: 10, partialCachedTokens: 4, partialReasoningTokens: 0,
    });
    expect(metrics.inputTokens).toBeUndefined();

    const run: RunReport = {
      version: 1,
      errors: [],
      exitCode: 1,
      cases: [
        {
          id: 'a',
          name: 'a',
          location: 'x',
          verdict: 'fail',
          message: '',
          report: { ...trial, metrics, fixtureHash: null, configHash: 'c', testId: 'a' },
        },
      ],
    };
    const output = terminal(run);
    expect(output).toContain('appeals 2 (upheld 1, overturned 1, skipped 1)');
  });

  it('mark overturned verdicts and fingerprint appealed findings under their first judge', async () => {
    const trial = await runTrials(() => {}, { trials: 1 });
    const runWith = (f: Finding): RunReport => {
      const report = structuredClone(trial);
      report.trials[0]!.attempts[0]!.findings = [f];
      report.trials[0]!.attempts[0]!.verdict = 'fail';
      return {
        version: 1,
        errors: [],
        exitCode: 1,
        cases: [
          {
            id: 'a',
            name: 'a',
            location: 'x',
            verdict: 'fail',
            message: '',
            report: { ...report, fixtureHash: null, configHash: 'c', testId: 'a' },
          },
        ],
      };
    };
    const appealed = runWith(finding('fail', { status: 'overturned', original: original('inconclusive') }));
    expect(terminal(appealed)).toContain('(overturned on appeal, was inconclusive)');
    expect(baselineData(appealed).cases[0]!.evaluators).toEqual(
      baselineData(runWith(finding('fail'))).cases[0]!.evaluators,
    );
  });

  it('changing only the appeals judge changes the first judge’s hash, even when nothing is appealed', async () => {
    const withModel = (model: string) => Object.assign(scripted(model, 'pass').evaluator, { identity: { provider: 'local', model } });
    const first = withModel('first');
    const hashWith = async (appeal?: Parameters<typeof defineJudge>[0]['appeal']) =>
      (await evaluate(record, 'States the window', defineJudge({ name: 'support', evaluator: first, ...(appeal ? { appeal } : {}) })))
        .judge!.hash;
    const plain = await hashWith();
    const small = await hashWith(withModel('small'));
    expect(small).not.toBe(plain);
    expect(await hashWith(withModel('small'))).toBe(small);
    expect(await hashWith(withModel('large'))).not.toBe(small);
    const appealsJudge = (instructions: string) =>
      defineJudge({ name: 'appeals', evaluator: withModel('small'), instructions });
    expect(await hashWith(appealsJudge('Be strict.'))).not.toBe(await hashWith(appealsJudge('Be kind.')));
    // A judge without an appeal keeps the hash it had before appeals were part of it.
    const { fingerprint } = await import('../src/records.js');
    expect(plain).toBe(
      fingerprint({ instructions: null, criterion: { criterion: 'States the window' }, provider: 'local', model: 'first' }),
    );
  });
});

const reports = new Map<string, () => TestReport>();
const lenient = defineJudge({
  name: 'returns-desk',
  evaluator: scripted('first', 'inconclusive').evaluator,
  appeal: scripted('appeals', 'pass').evaluator,
});
suiteTest({ artifacts: 'never' })(
  'passes when the appeals judge overturns an inconclusive verdict',
  { evaluator: lenient },
  async ({ run, task }) => {
    const answer = await run(() => 'Returns are accepted within 30 days.', {
      input: 'What is the return window?',
    });
    await expect(answer).toMeetCriterion('States the return window');
    reports.set('overturn', () => (task.meta as { circuit: TestReport }).circuit);
  },
);
afterAll(() => {
  const report = reports.get('overturn')!();
  expect(report.verdict).toBe('pass');
  expect(report.metrics.evaluator.appeals).toMatchObject({ overturned: 1, overturnRate: 1 });
});
