import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox | undefined;
let dir: string, cli: string;

beforeAll(() => {
  sandbox = createCliSandbox('circuit-baseline-cli-');
  ({ dir, cli } = sandbox);
  // Leaves a marker when it runs, so a test can tell whether the run started.
  writeFileSync(
    join(dir, 'a.test.js'),
    `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { test } from './dist/index.js';
    test('works', () => {
      writeFileSync('ran', '');
      // Takes the baseline's name during the run, so the write after the reports fails.
      if (process.env.TAKE_NAME) {
        mkdirSync('.circuit/baselines', { recursive: true });
        writeFileSync('.circuit/baselines/base.json', '{}');
      }
      if (process.env.BREAK) throw Object.assign(Error('down'), { name: 'InfrastructureError' });
    });
  `,
  );
}, 60000);
afterAll(() => sandbox?.remove());
beforeEach(() => {
  for (const name of ['ran', 'report.json', 'judged.test.js', '.circuit'])
    rmSync(join(dir, name), { recursive: true, force: true });
});

function circuit(args: string[], env: Record<string, string> = {}) {
  rmSync(join(dir, 'ran'), { force: true });
  const result = spawnSync(process.execPath, [cli, 'test', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0', ...env },
  });
  return { ...result, ran: existsSync(join(dir, 'ran')) };
}

test('checks baseline names before running, and replaces one only when asked', { timeout: 60000 }, () => {
  const first = circuit(['--save-baseline', 'base']);
  expect(first.status, first.stderr).toBe(0);
  expect(first.stderr).toContain('Saved baseline base (');

  const again = circuit(['--save-baseline', 'base']);
  expect(again).toMatchObject({ status: 2, ran: false });
  expect(again.stderr).toContain('Add --update-baseline to replace it');

  const missing = circuit(['--compare', 'nope']);
  expect(missing).toMatchObject({ status: 2, ran: false });
  expect(missing.stderr).toContain('Baseline nope not found');

  const update = circuit(['--save-baseline', 'base', '--update-baseline']);
  expect(update.status, update.stderr).toBe(0);
  expect(update.stderr).toContain('Saved baseline base (');

  const alone = circuit(['--update-baseline']);
  expect(alone).toMatchObject({ status: 2, ran: false });
  expect(alone.stderr).toContain('--update-baseline requires --save-baseline.');

  const partial = circuit(['--save-baseline', 'base', '--update-baseline', '--rerun', 'report.json']);
  expect(partial).toMatchObject({ status: 2, ran: false });
  expect(partial.stderr).toContain(
    '--update-baseline cannot be used with --rerun, which runs only the selected cases.',
  );
});

test('a report cannot replace a baseline being compared or saved', { timeout: 60000 }, () => {
  const path = join(dir, '.circuit/baselines/base.json');
  expect(circuit(['--save-baseline', 'base']).status).toBe(0);
  const original = readFileSync(path);
  for (const args of [
    ['--compare', 'base', '--output', 'json=.circuit/./baselines/base.json'],
    ['--save-baseline', 'base', '--update-baseline', '--reporter', 'junit', '--outputFile', path],
    ['--save-baseline', 'new', '--output', 'junit=.circuit/baselines/new.json'],
  ]) {
    const result = circuit(args);
    expect(result, result.stderr).toMatchObject({ status: 2, ran: false });
    expect(result.stderr).toContain('same file as baseline');
    expect(readFileSync(path)).toEqual(original);
    expect(existsSync(join(dir, '.circuit/baselines/new.json'))).toBe(false);
  }
  expect(circuit(['--compare', 'base']).status).toBe(0);
});

test('with checks configured, a run needs a baseline to compare with or to save', { timeout: 60000 }, () => {
  const config = join(dir, 'checked.config.mjs');
  writeFileSync(config, 'export default { baselineChecks: { minSamples: 1, maxPassRateDrop: 0 } };');
  const checked = (...args: string[]) => circuit(['--circuit-config', config, ...args]);
  const neither = checked();
  expect(neither).toMatchObject({ status: 2, ran: false });
  expect(neither.stderr).toContain('baselineChecks needs a baseline: add --compare, or --save-baseline to save one.');

  mkdirSync(join(dir, '.circuit/baselines'), { recursive: true });
  writeFileSync(join(dir, '.circuit/baselines/base.json'), '{"version":5,"cases":[]}');
  const old = checked('--compare', 'base');
  expect(old).toMatchObject({ status: 2, ran: false });
  expect(old.stderr).toContain('it has format 5');
  const again = checked('--save-baseline', 'base', '--update-baseline');
  expect(again.status, again.stderr).toBe(0);
  expect(circuit(['--compare', 'base']).status).toBe(0);
});

test.each(['suite', 'test'])('rejects ignored baseline checks at %s scope', { timeout: 60000 }, (scope) => {
  const options = '{ baselineChecks: { minSamples: 1, maxPassRateDrop: 0 } }';
  writeFileSync(
    join(dir, 'judged.test.js'),
    `
    import { test, suiteTest } from './dist/index.js';
    const register = ${scope === 'suite' ? 'suiteTest(' + options + ')' : 'test'};
    register('local baseline rule', ${scope === 'test' ? options : '{}'}, () => {});
  `,
  );
  const result = circuit(['judged.test.js', '--reporter', 'json']);
  expect(result.status, result.stderr).toBe(2);
  expect(result.stdout + result.stderr).toContain('baselineChecks must be configured at project scope');
});

test('current redaction rules cover names from an older baseline', { timeout: 60000 }, () => {
  writeFileSync(join(dir, 'judged.test.js'), "import { test } from './dist/index.js'; test('customer-42', () => {});");
  expect(circuit(['judged.test.js', '--save-baseline', 'base']).status).toBe(0);
  writeFileSync(join(dir, 'private.config.mjs'), "export default { redaction: { secrets: ['customer-42'] } };");
  const result = circuit([
    'a.test.js',
    '--compare',
    'base',
    '--circuit-config',
    'private.config.mjs',
    '--output',
    'json=report.json',
  ]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('[REDACTED]: missing');
  const json = readFileSync(join(dir, 'report.json'), 'utf8');
  expect(json).not.toContain('customer-42');
  expect(JSON.parse(json).comparison[0].before.name).toBe('[REDACTED]');
});

test('writes the reports even when the baseline is not saved', { timeout: 60000 }, () => {
  const errored = circuit(['--save-baseline', 'base', '--reporter', 'terminal,json', '--outputFile', 'report.json'], {
    BREAK: '1',
  });
  expect(errored).toMatchObject({ status: 2, ran: true });
  expect(errored.stdout).toContain('works');
  expect(errored.stderr).toContain('Baseline not saved: 1 test errored.');
  expect(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).cases).toHaveLength(1);

  // The outcome goes to stderr, so JSON on stdout still parses.
  const json = circuit(['--save-baseline', 'base', '--reporter', 'json']);
  expect(JSON.parse(json.stdout).exitCode).toBe(0);
  expect(json.stderr).toContain('Saved baseline base (');
});

test(
  'exits 2 when the baseline cannot be written, while the report keeps the exit code of the tests',
  { timeout: 60000 },
  () => {
    const result = circuit(['--save-baseline', 'base', '--reporter', 'json'], { TAKE_NAME: '1' });
    expect(result).toMatchObject({ status: 2, ran: true });
    expect(JSON.parse(result.stdout).exitCode).toBe(0);
    expect(result.stderr).toContain('Baseline not saved: Baseline base already exists');
  },
);

test("a changed judge's task is not a changed pass rate, in either direction", { timeout: 60000 }, () => {
  writeFileSync(
    join(dir, 'checked.config.mjs'),
    'export default { baselineChecks: { minSamples: 2, maxPassRateDrop: 0 } };',
  );
  // The agent always answers the same. Only the task decides whether the judge accepts it.
  writeFileSync(
    join(dir, 'judged.test.js'),
    `
    import { test, expect } from './dist/index.js';
    const judge = { async evaluate(record, { criterion }, { brief }) {
      const verdict = brief.task === 'Say blue.' ? 'pass' : 'fail';
      const evidence = [{ eventId: record.events.at(-1).id }];
      return { verdict, criterion, explanation: 'Read it.', evidence, evaluator: { provider: 'local', model: 'm' } };
    } };
    test('color', { evaluator: judge, task: process.env.TASK, fixture: 'color', trials: 2, minPassRate: 0 }, async ({ run }) => {
      await expect(await run(() => 'blue', { input: 'color' })).toMeetCriterion('Is the requested word');
    });
  `,
  );
  const judged = (task: string, ...args: string[]) => {
    const { status, stdout, stderr } = circuit(
      ['judged.test.js', '--circuit-config', 'checked.config.mjs', '--reporter', 'json', ...args],
      { TASK: task },
    );
    return { status, report: JSON.parse(stdout || 'null'), stderr };
  };
  for (const [name, before, after] of [
    ['worse', 'Say blue.', 'Say red.'],
    ['better', 'Say red.', 'Say blue.'],
  ] as const) {
    const saved = judged(before, '--save-baseline', name);
    expect(saved.status, saved.stderr).toBe(0);
    const changed = judged(after, '--compare', name);
    expect(changed.status, changed.stderr).toBe(3);
    expect(changed.report.comparison[0]).toMatchObject({
      state: 'matched',
      evaluatorChanged: true,
      rules: [{ rule: 'maxPassRateDrop', status: 'inconclusive', reason: 'evaluator_changed' }],
    });
    const same = judged(before, '--compare', name);
    expect(same.status, same.stderr).toBe(0);
    expect(same.report.comparison[0]).toMatchObject({ evaluatorChanged: false, rules: [{ status: 'pass' }] });
    expect(readFileSync(join(dir, `.circuit/baselines/${name}.json`), 'utf8')).not.toContain(before);
  }
});
