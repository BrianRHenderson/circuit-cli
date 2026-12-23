import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRerun } from '../src/rerun.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox | undefined;
let dir: string, cli: string, fixture: string, calls: string, reportFile: string;
let original: { cases: any[]; version: number; errors: string[]; exitCode: number; durationMs: number };
function run(...flags: string[]) {
  // Rerun preflight collects every test under the project root, which is the sandbox.
  const result = spawnSync(process.execPath, [cli, 'test', 'scenario.test.js', '--reporter', 'json', ...flags], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  expect(result.error).toBeUndefined();
  if (!result.stdout.trim()) throw Error(`CLI returned no JSON: ${result.stderr} (status ${result.status})`);
  return { ...result, json: JSON.parse(result.stdout) };
}
function clear() {
  writeFileSync(calls, '');
}
function recorded() {
  return readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).sort();
}
function save(value: unknown) {
  writeFileSync(reportFile, JSON.stringify(value));
}

beforeAll(() => {
  sandbox = createCliSandbox('circuit-rerun-');
  ({ dir, cli } = sandbox);
  fixture = join(dir, 'scenario.test.js');
  calls = join(dir, 'calls');
  reportFile = join(dir, 'report.json');
  writeFileSync(calls, '');
  writeFileSync(
    fixture,
    `
    import { describe, expect, test as native } from 'vitest';
    import { test, InconclusiveError } from './dist/index.js';
    import { appendFileSync } from 'node:fs';
    const record = (s) => appendFileSync(${JSON.stringify(calls)}, s + '\\n');
    describe('outer', () => describe('inner', () => {
      test('same', { caseId:'a', trials:1, timeout:5000, fixture:{value:1}, artifacts:'never', setup: () => record('setup') }, () => { record('a'); expect(1).toBe(2) });
      test('same', { caseId:'b', fixture:{value:2}, artifacts:'never' }, () => { record('b') });
      test('error', { artifacts:'never' }, () => { record('error'); throw Error('error') });
      test('uncertain', { artifacts:'never' }, () => { record('uncertain'); throw new InconclusiveError('uncertain') });
      native('native', () => { record('native'); expect(1).toBe(2) });
      test.skip('skipped', () => record('skipped'));
    }));
  `,
  );
  const initial = run();
  original = initial.json;
  expect(original.cases.map((c) => c.verdict)).toEqual(['fail', 'pass', 'error', 'inconclusive', 'fail', 'skip']);
  expect(original.durationMs).toBeGreaterThan(0);
  // Vitest gives no time for a skipped test.
  expect(original.cases.map((c) => typeof c.durationMs)).toEqual([...Array(5).fill('number'), 'undefined']);
  save(original);
}, 60000);
afterAll(() => sandbox?.remove());

test('rejects a case whose report names another test', () => {
  const report = structuredClone(original);
  report.cases[0].report.testId = 'other';
  expect(() => parseRerun(report, false, false)).toThrow(
    `Inconsistent case ID in rerun report: ${report.cases[0].id} differs from cases.0.report.testId`,
  );
});

test('rejects mixed fallback selection before any callback and emits JSON', () => {
  clear();
  const result = run('--rerun', reportFile);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('Fallback ID requires --allow-fallback-ids');
  expect(result.json.exitCode).toBe(2);
  expect(recorded()).toEqual([]);
}, 30000);

test('runs exact matches with fallback override and additive verdicts', () => {
  clear();
  const result = run(
    '--rerun',
    reportFile,
    '--allow-fallback-ids',
    '--include-errors',
    '--include-inconclusive',
    '--timeout',
    '6000',
    '--trials',
    '2',
  );
  expect(result.status).toBe(2);
  expect(recorded()).toEqual(['a', 'a', 'error', 'error', 'native', 'setup', 'setup', 'uncertain', 'uncertain']);
  expect(result.json.rerun.selectedIds).toHaveLength(4);
  const rerun = result.json.cases.find((c: { id: string }) => c.id === original.cases[0].id);
  expect(rerun.report.cliOverrides).toEqual([
    { setting: 'trials', test: 1, cli: 2 },
    { setting: 'timeout', test: 5000, cli: 6000 },
  ]);
  expect(result.json.rerun.warnings.join(' ')).toContain('less reliable');
  expect(result.json.rerun.warnings.join(' ')).toContain('unverifiable');
}, 30000);

test('reads a report from before version 2', () => {
  clear();
  save({ ...original, version: 1, cases: [original.cases[0]] });
  expect(original.version).toBe(2);
  expect(run('--rerun', reportFile).json.rerun.selectedIds).toEqual([original.cases[0].id]);
  expect(recorded()).toEqual(['a', 'setup']);
  save(original);
}, 30000);

test('intersects current name filter and reports excluded IDs', () => {
  clear();
  const result = run('--rerun', reportFile, '--allow-fallback-ids', '--include-errors', '-t', 'error');
  expect(recorded()).toEqual(['error']);
  expect(result.json.rerun.selectedIds).toHaveLength(1);
  expect(result.json.rerun.warnings.join(' ')).toContain('Excluded by current filters');
}, 30000);

test('reports stale and fallback problems together before any callback', () => {
  clear();
  const altered = structuredClone(original);
  altered.cases[0].report.fixtureHash = 'changed';
  altered.cases.push({ id: 'missing', idSource: 'stable', verdict: 'fail' });
  save(altered);
  const result = run('--rerun', reportFile);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('Fixture changed');
  expect(result.stderr).toContain('Missing case');
  expect(result.stderr).toContain('Fallback ID requires');
  expect(recorded()).toEqual([]);
  save(original);
}, 30000);

test('rejects duplicates, invalid verdicts and empty selections', () => {
  clear();
  for (const cases of [
    [original.cases[0], original.cases[0]],
    [{ ...original.cases[0], verdict: 'bad' }],
    [original.cases[1]],
  ]) {
    save({ ...original, cases });
    const result = run('--rerun', reportFile);
    expect(result.status).toBe(2);
    expect(result.json.exitCode).toBe(2);
    expect(recorded()).toEqual([]);
  }
  save(original);
}, 60000);

test('supports fallback-only reports with an explicit override', () => {
  clear();
  save({ ...original, cases: [original.cases[4]] });
  expect(run('--rerun', reportFile).status).toBe(2);
  expect(recorded()).toEqual([]);
  const result = run('--rerun', reportFile, '--allow-fallback-ids');
  expect(result.status).toBe(1);
  expect(recorded()).toEqual(['native']);
  expect(result.json.rerun.warnings.join(' ')).toContain('less reliable');
  save(original);
}, 30000);

test('finds a failed case again from another folder of the project', () => {
  const nested = join(dir, 'nested');
  const config = join(dir, 'nested.config.mjs');
  mkdirSync(nested);
  try {
    writeFileSync(config, 'export default { artifacts: "never" };');
    writeFileSync(
      join(nested, 'inner.test.js'),
      "import { test } from '../dist/index.js'; test('inner', () => { throw Error('x') });",
    );
    const from = (cwd: string, ...flags: string[]) => {
      const result = spawnSync(
        process.execPath,
        [cli, 'test', 'inner.test.js', '--reporter', 'json', '--circuit-config', config, ...flags],
        { cwd, encoding: 'utf8' },
      );
      return JSON.parse(result.stdout);
    };
    const first = from(dir);
    save(first);
    const again = from(nested, '--rerun', reportFile, '--include-errors');
    expect(again.errors).toEqual([]);
    expect(again.rerun.selectedIds).toEqual([first.cases[0].id]);
    expect(again.cases[0]).toMatchObject({ id: first.cases[0].id, idSource: 'stable', verdict: 'error' });
  } finally {
    rmSync(nested, { recursive: true, force: true });
    save(original);
  }
}, 30000);

test('rejects ambiguous current IDs without dispatch', () => {
  clear();
  const source = readFileSync(fixture, 'utf8');
  writeFileSync(fixture, source.replace("test('same', { caseId:'b'", "test('same', { caseId:'a'"));
  const result = run('--rerun', reportFile, '--allow-fallback-ids');
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('Ambiguous case');
  expect(recorded()).toEqual([]);
  writeFileSync(fixture, source);
}, 30000);

test('treats a live report as data under current mock-only configuration', () => {
  clear();
  const config = join(dir, 'mock.config.mjs');
  writeFileSync(config, 'export default { mode: "mock", allowLive: false };');
  const live = run('--mode', 'live').json;
  clear();
  live.cases = [live.cases[0]];
  Object.assign(live, { mode: 'live', config: { allowLive: true, mode: 'live' } });
  save(live);
  const result = run('--rerun', reportFile, '--circuit-config', config);
  expect(result.status).toBe(1);
  expect(recorded()).toEqual(['a', 'setup']);
  save(original);
}, 30000);

test('rechecks identity before setup when a fixture changes after collection', () => {
  clear();
  save({ ...original, cases: [original.cases[0]] });
  const source = readFileSync(fixture, 'utf8');
  const countFile = join(dir, 'count');
  writeFileSync(countFile, '0');
  const counter = `import { readFileSync, writeFileSync } from 'node:fs';
    const countPath = ${JSON.stringify(countFile)};
    const count = Number(readFileSync(countPath, 'utf8')) + 1;
    writeFileSync(countPath, String(count));
`;
  writeFileSync(fixture, counter + source.replace('fixture:{value:1}', 'fixture:{value:count >= 3 ? 9 : 1}'));
  try {
    const result = run('--rerun', reportFile);
    expect(result.status).toBe(2);
    expect(result.json.cases.map((c: { message: string }) => c.message).join(' ')).toContain('identity changed');
    expect(recorded()).toEqual([]);
  } finally {
    writeFileSync(fixture, source);
    save(original);
  }
}, 30000);
