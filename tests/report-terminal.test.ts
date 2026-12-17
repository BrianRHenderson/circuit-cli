import { describe, expect, test } from 'vitest';
import { join } from 'node:path';
import { defineAdapter, runAgent, runTrials } from '../src/index.js';
import { terminal, type CaseReport, type RunReport } from '../src/report.js';
import { displayLocation, runSummary } from '../src/report-terminal.js';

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
    expect(text).toContain('1/1 passed (100.0%), 0 failed, 0 errors, 0 inconclusive, 0 missing');
    expect(text).toContain('Recorded success (1/1): 95% Wilson interval');
    expect(text).toContain('Conclusive success (1/1): 95% Wilson interval');
  });

  test('the summary counts verdicts and leaves out zeros', async () => {
    const report = run([await testCase('a', 1), await testCase('b', 1, [1]), await testCase('c', 1)]);
    expect(runSummary(report, 1234)).toBe('3 tests: 2 passed, 1 error (1.23 s)');
    expect(terminal(report, { durationMs: 1234 }).split('\n').at(-1)).toBe('3 tests: 2 passed, 1 error (1.23 s)');
  });

  test('locations outside the project stay absolute', () => {
    const outside = join(process.cwd(), '..', 'elsewhere', 'x.test.ts') + ':9';
    expect(displayLocation(outside)).toBe(outside);
    expect(displayLocation('fixture')).toBe('fixture');
  });
});
