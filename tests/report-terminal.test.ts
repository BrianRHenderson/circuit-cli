import { describe, expect, test } from 'vitest';
import { join, win32 } from 'node:path';
import { defineAdapter, expect as circuitExpect, runAgent, runTrials } from '../src/index.js';
import { terminal, type CaseReport, type RunReport } from '../src/report.js';
import { displayLocation, runSummary } from '../src/report-terminal.js';
import { RunBudgetLedger } from '../src/run-budget.js';
import { explainGap } from '../src/inconclusive-message.js';
import type { Finding } from '../src/matchers.js';

const unit = defineAdapter({
  name: 'unit',
  capabilities: { tools: 'unavailable', models: 'unavailable' },
  execute: () => 'ok',
});

async function testCase(name: string, trials: number, failOn: number[] = []): Promise<CaseReport> {
  let trial = 0;
  const report = await runTrials(
    async ({ records }) => {
      records.push(await runAgent(unit, { input: null }));
      if (failOn.includes(++trial)) throw new Error('Agent said no on trial ' + trial);
    },
    { trials },
  );
  return {
    id: name,
    name,
    location: join(process.cwd(), 'tests', name + '.circuit.test.ts') + ':3',
    verdict: report.verdict,
    message: report.verdict === 'pass' ? '' : '0/1 passed. Trial 1 Agent said no on trial 1',
    report: { ...report, testId: name, fixtureHash: null, configHash: 'x' },
  };
}
const run = (cases: CaseReport[]): RunReport => ({ version: 1, errors: [], exitCode: 0, cases });

describe('terminal reporter', () => {
  test('a one-trial pass is a single line with a relative location', async () => {
    const text = terminal(run([await testCase('greets', 1)]));
    const [first, blank, summary] = text.split('\n');
    expect(first).toMatch(/^PASS greets \(tests\/greets\.circuit\.test\.ts:3\) [\d.]+ ms$/);
    expect(blank).toBe('');
    expect(summary).toBe('1 test: 1 passed');
    expect(text).not.toContain('Wilson');
  });

  test("a failure prints its cause once, with the trial's trace", async () => {
    const text = terminal(run([await testCase('refuses', 1, [1])]));
    expect(text.match(/Agent said no on trial 1/g)).toHaveLength(1);
    expect(text).toMatch(/agent\.started → \d+ agent\.completed/);
  });

  test('a critical violation explains a failure above the pass rate', async () => {
    const report = await runTrials(
      async (env) => {
        if (env.trial === 1) await env.critical(() => circuitExpect(1).toBe(2));
      },
      { trials: 4, minPassRate: 0.5 },
    );
    const failed = { ...(await testCase('leaks', 1)), verdict: report.verdict, report: { ...report, testId: 'leaks', fixtureHash: null, configHash: 'x' } };
    expect(terminal(run([failed]))).toContain('3/4 passed (75.0%), 1 failed, 1 critical violation');
  });

  test('several trials show counts, the intervals that differ and the failing trial', async () => {
    const text = terminal(run([await testCase('flaky', 4, [2])]));
    // A plain Error from the test body is a harness error, not an agent failure.
    expect(text).toContain('3/4 passed (75.0%), 1 error');
    expect(text).toMatch(/95% CI [\d.]+% to [\d.]+% \(3 of 3 conclusive trials\)/);
    expect(text).toMatch(/95% CI [\d.]+% to [\d.]+% counting inconclusive, errored and missing trials as failures/);
    expect(text).toContain('Trial 2 error Agent said no on trial 2');
  });

  test('verbose keeps the full output', async () => {
    const text = terminal(run([await testCase('greets', 1)]), { verbose: true });
    expect(text).toContain('1/1 passed (100.0%), 0 failed, 0 critical violations, 0 errors, 0 inconclusive, 0 missing');
    expect(text).toContain('Recorded success (1/1): 95% Wilson interval');
    expect(text).toContain('Conclusive success (1/1): 95% Wilson interval');
  });

  test('the summary counts verdicts and leaves out zeros', async () => {
    const report = run([await testCase('a', 1), await testCase('b', 1, [1]), await testCase('c', 1)]);
    expect(runSummary(report, 1234)).toBe('3 tests: 2 passed, 1 error (1.23 s)');
    expect(terminal(report, { durationMs: 1234 }).split('\n').at(-1)).toBe('3 tests: 2 passed, 1 error (1.23 s)');
  });

  test('notes go after the cases and before the summary', async () => {
    const lines = terminal(run([await testCase('a', 1)]), { durationMs: 1000, notes: ['Note: x'] }).split('\n');
    expect(lines.slice(-4)).toEqual(['', 'Note: x', '', '1 test: 1 passed (1.00 s)']);
  });

  test('locations outside the project stay absolute', () => {
    const outside = join(process.cwd(), '..', 'elsewhere', 'x.test.ts') + ':9';
    expect(displayLocation(outside)).toBe(outside);
    expect(displayLocation('fixture')).toBe('fixture');
  });

  test('Windows paths show relative with forward slashes', () => {
    expect(displayLocation('C:\\proj\\tests\\a.test.ts:3', 'C:\\proj', win32)).toBe('tests/a.test.ts:3');
    expect(displayLocation('C:\\proj\\..cache\\a.test.ts', 'C:\\proj', win32)).toBe('..cache/a.test.ts');
    expect(displayLocation('D:\\other\\a.test.ts:3', 'C:\\proj', win32)).toBe('D:\\other\\a.test.ts:3');
    expect(displayLocation('tests\\a.test.ts', 'C:\\proj', win32)).toBe('tests/a.test.ts');
  });

  test('an inconclusive finding prints its claim, the fix and the values on separate lines', async () => {
    const report = await runTrials(
      async ({ records }) => {
        const record = await runAgent(unit, { input: null });
        records.push(record);
        circuitExpect(record).not.toHaveCalledTool('issueRefund');
      },
      { trials: 1 },
    );
    // Inside a Circuit test the matcher records this finding; runTrials alone doesn't.
    const finding: Finding = {
      matcher: 'toHaveCalledTool',
      verdict: 'inconclusive',
      negated: true,
      expected: 'issueRefund',
      actual: [],
      explanation: explainGap({ kind: 'tools', coverage: 'unavailable', adapter: 'unit' }, 'tool issueRefund to have been called', true)!,
      evidenceIds: [],
      durationMs: 0,
    };
    const [trial] = report.trials;
    const withFinding = { ...report, trials: [{ ...trial!, attempts: [{ ...trial!.attempts[0]!, findings: [finding] }] }] };
    const text = terminal(
      run([
        {
          id: 'unsure',
          name: 'unsure',
          location: 'tests/unsure.circuit.test.ts:1',
          verdict: report.verdict,
          message: '',
          report: { ...withFinding, testId: 'unsure', fixtureHash: null, configHash: 'x' },
        },
      ]),
    );
    const lines = text.split('\n');
    const claim = lines.findIndex((l) => l.includes(`toHaveCalledTool Can't prove that "tool issueRefund to have been called" is false`));
    expect(claim).toBeGreaterThan(-1);
    expect(lines[claim + 1]).toMatch(/^\s+Route tool calls through context\.callTool/);
    expect(lines.slice(claim).some((l) => /^\s+expected "issueRefund" observed \[\]$/.test(l))).toBe(true);
    expect(text.match(/Can't prove/g)).toHaveLength(1);
  });
});

describe('partially executed blocked trials', () => {
  async function partialCase(trials: number): Promise<CaseReport> {
    const { ConfigurationError } = await import('../src/trials.js');
    let trial = 0;
    const report = await runTrials(
      async ({ records }) => {
        // Trial 1 completes a valid execution before reaching the bad adapter; later trials are blocked.
        if (++trial === 1) records.push(await runAgent(unit, { input: 'secret-input' }));
        throw new ConfigurationError('Adapter "offline" requires capabilities.live: true for live mode.');
      },
      { trials },
    );
    const configurationErrors = [{ message: 'Adapter "offline" requires capabilities.live: true for live mode.', blockedTrials: trials }];
    return {
      id: 'partial', name: 'partial', location: 'tests/partial.circuit.test.ts:3', verdict: report.verdict, message: '',
      report: { ...report, configurationErrors, testId: 'partial', fixtureHash: null, configHash: 'x' },
    };
  }

  test('verbose output keeps the evidence collected before the configuration error', async () => {
    const c = await partialCase(3);
    expect(c.report!.trials[0]!.records).toHaveLength(1);
    const text = terminal(run([c]), { verbose: true });
    expect(text).toContain('Trial 1 blocked after 1 execution');
    expect(text).toMatch(/agent\.started → \d+ agent\.completed/);
    // Trials that never ran stay out of the trial lines; the grouped diagnostic is printed once.
    expect(text).not.toContain('Trial 2 blocked');
    expect(text.match(/requires capabilities\.live/g)).toHaveLength(1);
    expect(text).toContain('3 blocked trials');
  });

  test('compact output stays one line for the partial trial and its trace', async () => {
    const text = terminal(run([await partialCase(2)]));
    expect(text).toContain('Trial 1 blocked after 1 execution');
    expect(text.match(/requires capabilities\.live/g)).toHaveLength(1);
    expect(text).not.toContain('Trial 2');
  });

  test('a findings-only blocked trial shows the finding without an execution count', async () => {
    const c = await partialCase(1);
    const trial = c.report!.trials[0]!;
    trial.records = [];
    const attempt = trial.attempts[0]!;
    attempt.records = [];
    attempt.findings = [{
      matcher: 'toEqual', verdict: 'fail', negated: false, expected: 'a', actual: 'b', explanation: 'Fixture mismatch', evidenceIds: [], durationMs: 0,
    }];
    const text = terminal(run([c]), { verbose: true });
    expect(text).toContain('Trial 1 blocked\n');
    expect(text).toContain('toEqual');
  });

  test('a blocked trial with no evidence prints no trial line', async () => {
    const c = await partialCase(1);
    c.report!.trials[0]!.records = [];
    c.report!.trials[0]!.attempts[0]!.records = [];
    const text = terminal(run([c]), { verbose: true });
    expect(text).not.toContain('Trial 1 blocked');
    expect(text).toContain('1 blocked trial)');
  });
});

describe('readable numbers', () => {
  const lines = (report: Partial<RunReport>) => terminal({ ...run([]), ...report }).split('\n');

  test('baseline rules drop floating-point noise and keep small values', () => {
    const rule = { rule: 'maxCostIncrease', threshold: 0.1, units: 'cost', status: 'pass' as const };
    const text = lines({
      comparison: [{
        id: 'a', state: 'matched', configChanged: false, agentChanged: false, evaluatorChanged: false,
        stateChanged: false, stateIgnoreChanged: false,
        rules: [
          { ...rule, baseline: 0.1 + 0.2, observed: 23.674999999999955 },
          { ...rule, baseline: null, observed: 0.00000012 },
        ],
      }],
    });
    expect(text[2]).toBe('    PASS maxCostIncrease: baseline 0.3, observed 23.675, threshold 0.1 cost');
    expect(text[3]).toBe('    PASS maxCostIncrease: baseline ?, observed 1.2e-7, threshold 0.1 cost');
  });

  test('the run budget is a short summary', () => {
    const ledger = new RunBudgetLedger({ modelCalls: 2, cost: 0.5, evaluator: { modelCalls: 1 }, maxAppeals: 3 });
    ledger.reserve('a', 'agent', 0.1);
    ledger.dispatch('a');
    ledger.settle('a', 0.1);
    ledger.reserve('b', 'agent', 0.2);
    expect(() => ledger.reserve('c', 'agent', 0.1)).toThrow();
    expect(lines({ runBudget: ledger.snapshot() })).toEqual([
      'Run budget (hard)',
      '  overall: 2 of 2 model calls, cost 0.1 of 0.5, 0.2 reserved',
      '  agent: 2 model calls, cost 0.1, 0.2 reserved',
      '  evaluator: 0 of 1 model call, cost 0',
      '  appeals: 0 of 3',
      '  blocked 1 call: Model call budget exhausted',
    ]);
  });
});
