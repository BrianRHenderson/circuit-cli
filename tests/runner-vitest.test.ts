import { expect, test } from 'vitest';
import { createVitestRunner, vitestOptions } from '../src/runner/vitest.js';
import type { RunnerResult } from '../src/runner/types.js';

// The Vitest adapter's mapping of Circuit settings onto Vitest options.
test('maps Circuit settings onto Vitest options', () => {
  const batch = vitestOptions({ args: [], include: ['a.test.ts'], exclude: ['b/**'], fileConcurrency: 1, isolation: 'process' });
  expect(batch.options.run).toBe(true);
  expect(batch.options.watch).toBe(false);
  expect(batch.options.include).toEqual(['a.test.ts']);
  expect(batch.options.exclude).toEqual(['b/**']);
  expect(batch.options.maxWorkers).toBe(1);
  expect(batch.options.fileParallelism).toBe(false);
  expect(batch.options.pool).toBe('forks');
  expect(batch.options.isolate).toBe(true);
  expect(batch.options.includeTaskLocation).toBe(true);

  const watched = vitestOptions({ args: ['--watch'], include: [], exclude: [], isolation: 'worker' });
  expect(watched.options.watch).toBe(true);
  expect(watched.options.run).toBe(false);
  expect(watched.options.maxWorkers).toBeUndefined();
  expect(watched.options.pool).toBeUndefined();
});

// runCases groups the chosen cases by file, so each file runs only its own chosen tests.
test('runCases runs only the chosen cases, from several files', async () => {
  const include = ['tests/fixtures/runner-grouping/*.case.ts'];
  const runner = createVitestRunner({ args: [], include, exclude: [], isolation: 'worker' });
  try {
    const selection = await runner.collect('selected');
    expect(selection.cases.map((c) => c.name).sort()).toEqual(['a1', 'a2', 'b1', 'b2']);
    const chosen = selection.cases.filter((c) => c.name === 'a1' || c.name === 'b2');
    expect(new Set(chosen.map((c) => c.file)).size).toBe(2);

    let result: RunnerResult | undefined;
    await selection.runCases(chosen, {
      onRunEnd(run) {
        result = run;
      },
    });
    const passed = result!.cases.filter((c) => c.state === 'passed').map((c) => c.name).sort();
    expect(passed).toEqual(['a1', 'b2']);
    expect(result!.errors).toEqual([]);
  } finally {
    await runner.close();
  }
}, 60000);

// Vitest doesn't pass CLI include and exclude on to projects, so the runner applies them to each one.
test('runs Circuit tests in each Vitest project under that project’s own config', async () => {
  const root = 'tests/fixtures/runner-projects';
  const runner = createVitestRunner({ args: ['--root', root], include: ['**/*.circuit.case.ts'], exclude: [], isolation: 'worker' });
  try {
    const selection = await runner.collect('selected');
    expect(selection.cases.map((c) => [c.project, c.name]).sort()).toEqual([
      ['a', 'a uses its own config'],
      ['b', 'b uses its own config'],
    ]);
    let result: RunnerResult | undefined;
    await selection.runCases(selection.cases, {
      onRunEnd(run) {
        result = run;
      },
    });
    expect(result!.cases.map((c) => c.state)).toEqual(['passed', 'passed']);
    expect((await runner.collect('all')).cases).toHaveLength(2);
    let full: RunnerResult | undefined;
    const handle = await runner.run({
      onRunEnd(run) {
        full = run;
      },
    });
    await handle.close();
    expect(full!.cases.map((c) => [c.name, c.state]).sort()).toEqual([
      ['a uses its own config', 'passed'],
      ['b uses its own config', 'passed'],
    ]);
  } finally {
    await runner.close();
  }
}, 60000);
