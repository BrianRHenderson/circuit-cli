import { expect, test } from 'vitest';
import { join } from 'node:path';
import { collectReport } from '../src/run-report.js';
import { rerunSelectionMetadata, selectRerun, stableCaseId } from '../src/rerun.js';
import type { RunnerCase } from '../src/runner/types.js';

// Reporting and rerun selection work from runner-neutral cases, with no Vitest objects.
function runnerCase(overrides: Partial<RunnerCase> = {}): RunnerCase {
  return {
    id: 'native-1',
    project: '',
    file: join(process.cwd(), 'agent.circuit.test.ts'),
    suites: ['agent'],
    name: 'answers',
    fullName: 'agent > answers',
    line: 4,
    mode: 'run',
    state: 'passed',
    errors: [],
    ...overrides,
  };
}

test('builds a run report from runner cases', () => {
  const report = collectReport({
    cases: [
      runnerCase(),
      runnerCase({
        id: 'native-2',
        name: 'fails',
        fullName: 'agent > fails',
        state: 'failed',
        errors: [{ name: 'AssertionError', message: 'nope' }],
      }),
    ],
    errors: [],
  });
  expect(report.cases.map((c) => [c.id, c.idSource, c.verdict, c.location.endsWith(':4')])).toEqual([
    ['native-1', 'vitest', 'pass', true],
    ['native-2', 'vitest', 'fail', true],
  ]);
  expect(report.exitCode).toBe(1);
});

test('an empty run is an error, and says where tests come from unless something else went wrong', () => {
  const advice = /^No tests discovered\. .*\*\*\/\*\.circuit\.test\.\{ts,mts,cts,js,mjs,cjs\}\.$/;
  expect(collectReport({ cases: [], errors: [] })).toMatchObject({
    errors: [expect.stringMatching(advice)],
    exitCode: 2,
  });
  // The files were found, so advice about finding them would lead away from the cause.
  expect(collectReport({ cases: [], errors: ['boom'] })).toMatchObject({ errors: ['boom'], exitCode: 2 });
});

test('selects rerun cases by stable ID', () => {
  const registered = runnerCase({ registration: { fixtureHash: 'abc' } });
  const id = stableCaseId(registered)!;
  expect(stableCaseId(runnerCase())).toBeNull();
  const { selected, diagnostics } = selectRerun(
    [{ id, source: 'stable', fixtureHash: 'abc' }],
    [registered, runnerCase({ id: 'other', name: 'other' })],
    [registered],
    false,
  );
  expect(diagnostics).toEqual([]);
  expect(rerunSelectionMetadata(selected)).toEqual({ [registered.id]: { id, fixtureHash: 'abc' } });
  expect(selected.map((s) => s.test)).toEqual([registered]);
});
