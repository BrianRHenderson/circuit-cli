import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox | undefined;
let dir: string,
  cli: string,
  fixture: string,
  store: string,
  always: string,
  notes: string,
  outside: string,
  added: string[];
let report: {
  cases: {
    name: string;
    verdict: string;
    report: { trials: { attempts: { artifacts: string[]; error?: string }[] }[] };
  }[];
};

beforeAll(() => {
  sandbox = createCliSandbox('circuit-artifacts-');
  ({ dir, cli } = sandbox);
  fixture = join(dir, 'scenario.test.js');
  store = join(dir, 'store');
  always = join(dir, 'always');
  notes = join(dir, 'notes');
  outside = join(dir, 'outside');
  mkdirSync(outside);
  added = [join(store, 'extra.txt'), join(outside, 'mine.txt')];
  writeFileSync(
    fixture,
    `
    import { expect } from 'vitest';
    import { test, InfrastructureError } from './dist/index.js';
    import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
    const options = { artifacts: 'on-failure', directory: ${JSON.stringify(store)} };
    const written = () => (existsSync(${JSON.stringify(store)}) ? readdirSync(${JSON.stringify(store)}).length : 0);
    test('passes', options, async ({ run }) => {
      await run(async () => 'ok', { input: 1 });
      appendFileSync(${JSON.stringify(notes)}, 'mid-trial ' + written() + '\\n');
    });
    test('fails', options, async ({ run }) => {
      await run(async () => 'ok', { input: 2 });
      expect(1).toBe(2);
    });
    test('adds files', options, async ({ run, artifacts }) => {
      await run(async () => 'ok', { input: 4 });
      mkdirSync(${JSON.stringify(store)}, { recursive: true });
      for (const file of ${JSON.stringify(added)}) writeFileSync(file, 'x');
      artifacts.push(...${JSON.stringify(added)});
    });
    const log = ${JSON.stringify(join(outside, 'log.txt'))};
    const attachTwo = async ({ attach, onCleanup }) => {
      writeFileSync(log, 'first');
      onCleanup(() => rmSync(log));
      await attach(log);
      writeFileSync(log, 'second');
      await attach(log);
    };
    test('attaches and fails', options, async (ctx) => {
      await attachTwo(ctx);
      expect(1).toBe(2);
    });
    // After a test whose copies stay, so removing these must leave those alone.
    test('attaches and passes', options, attachTwo);
    test('attaches with never', { ...options, artifacts: 'never' }, async (ctx) => {
      await attachTwo(ctx);
      expect(ctx.artifacts).toEqual([]);
    });
    test('attaches in a cleanup', options, async ({ attach, onCleanup }) => {
      writeFileSync(log, 'closed');
      onCleanup(() => attach(log));
      expect(1).toBe(2);
    });
    test('attaches with always', { ...options, artifacts: 'always' }, attachTwo);
    let late;
    test('ends', options, ({ attach }) => {
      late = attach;
    });
    test('attaches to an ended trial', options, () => late(log));
    test('attaches a missing file', options, ({ attach }) => attach('missing.txt'));
    test('attaches a folder', options, ({ attach }) => attach(${JSON.stringify(outside)}));
    let attempt = 0;
    test('retries', { ...options, retries: 1 }, async ({ run }) => {
      attempt++;
      await run(async () => 'ok', { input: 'attempt-' + attempt });
      if (attempt === 1) throw new InfrastructureError('flaky');
    });
    test('throws', options, async ({ run }) => {
      await run(async () => { throw Error('boom'); }, { input: 'thrown' });
    });
    test('always', { artifacts: 'always', directory: ${JSON.stringify(always)} }, async ({ run, artifacts }) => {
      await run(async () => 'public-marker private-value', { input: 3 });
      appendFileSync(${JSON.stringify(notes)}, 'always ' + artifacts.length + ' ' + readdirSync(${JSON.stringify(join(always, 'runs'))}).length + '\\n');
    });
  `,
  );
  writeFileSync(join(dir, 'circuit.config.ts'), "export default { redaction: { secrets: ['private-value'] } };");
  const result = spawnSync(process.execPath, [cli, 'test', 'scenario.test.js', '--reporter', 'json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  if (!result.stdout.trim()) throw Error(`CLI returned no JSON: ${result.stderr} (status ${result.status})`);
  report = JSON.parse(result.stdout);
  if (!report.cases.length) throw Error('No cases: ' + result.stdout.slice(0, 800) + result.stderr.slice(0, 800));
}, 60000);
afterAll(() => sandbox?.remove());

const inputs = (folder: string) =>
  readdirSync(join(folder, 'runs'))
    .map((file) => JSON.parse(readFileSync(join(folder, 'runs', file), 'utf8')).input)
    .sort((a, b) => String(a).localeCompare(String(b)));

test('catching a required artifact write failure cannot turn it into a pass', { timeout: 60000 }, () => {
  writeFileSync(join(dir, 'private-value'), 'blocks the directory');
  writeFileSync(
    join(dir, 'blocked.test.js'),
    `
    import { test } from './dist/index.js';
    test('caught', { artifacts: 'always', directory: 'private-value' }, async ({ run }) => {
      await run(() => 'done', { input: 1 }).catch(() => {});
    });
  `,
  );
  const result = spawnSync(
    process.execPath,
    [cli, 'test', 'blocked.test.js', '--reporter', 'json', '--save-baseline', 'blocked'],
    { cwd: dir, encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(2);
  const attempt = JSON.parse(result.stdout).cases[0].report.trials[0].attempts[0];
  expect(attempt).toMatchObject({ verdict: 'error', artifacts: [], error: expect.stringContaining('[REDACTED]') });
  expect(attempt.records).toHaveLength(1);
  expect(result.stdout + result.stderr).not.toContain('private-value');
  expect(existsSync(join(dir, '.circuit/baselines/blocked.json'))).toBe(false);
});

test('reports the expected verdicts', () => {
  expect(report.cases.map((c) => [c.name, c.verdict])).toEqual([
    ['passes', 'pass'],
    ['fails', 'fail'],
    ['adds files', 'pass'],
    ['attaches and fails', 'fail'],
    ['attaches and passes', 'pass'],
    ['attaches with never', 'pass'],
    ['attaches in a cleanup', 'fail'],
    ['attaches with always', 'pass'],
    ['ends', 'pass'],
    ['attaches to an ended trial', 'error'],
    ['attaches a missing file', 'error'],
    ['attaches a folder', 'error'],
    ['retries', 'pass'],
    ['throws', 'fail'],
    ['always', 'pass'],
  ]);
});

test('on-failure writes nothing during a trial', () => {
  expect(readFileSync(notes, 'utf8')).toContain('mid-trial 0');
});

test('on-failure keeps only non-passing attempts, including failed retries and ExecutionError records', () => {
  // 'fails' (2), the failed first attempt of 'retries', and the record from the thrown agent.
  expect(inputs(store)).toEqual([2, 'attempt-1', 'thrown']);
});

const attemptOf = (name: string) => report.cases.find((c) => c.name === name)!.report.trials[0]!.attempts[0]!;

test('Circuit deletes no file that a test listed', () => {
  expect(added.map((file) => existsSync(file))).toEqual([true, true]);
  expect(attemptOf('adds files').artifacts).toEqual(added);
});

const copiesOf = (name: string) =>
  attemptOf(name).artifacts.map((file) => [basename(file), readFileSync(file, 'utf8')]);

test('attach keeps a copy of each file as it was, for an attempt that does not pass or with always', () => {
  const both = [
    ['log.txt', 'first'],
    ['2-log.txt', 'second'],
  ];
  expect(copiesOf('attaches and fails')).toEqual(both);
  expect(copiesOf('attaches with always')).toEqual(both);
  expect(copiesOf('attaches in a cleanup')).toEqual([['log.txt', 'closed']]);
  expect(attemptOf('attaches and passes').artifacts).toEqual([]);
  const kept = ['attaches and fails', 'attaches with always', 'attaches in a cleanup'];
  expect(readdirSync(join(store, 'attachments')).sort()).toEqual(
    kept.map((name) => basename(dirname(attemptOf(name).artifacts[0]!))).sort(),
  );
});

test('attach names a file it cannot copy', () => {
  expect(attemptOf('attaches to an ended trial').error).toContain('the trial has ended. Await attach.');
  expect(attemptOf('attaches a missing file').error).toBe("Can't attach missing.txt: there is no such file.");
  expect(attemptOf('attaches a folder').error).toBe(`Can't attach ${outside}: it is not a file.`);
});

test('always writes each record as soon as it is captured', () => {
  expect(readFileSync(notes, 'utf8')).toContain('always 1 1');
  expect(inputs(always)).toEqual([3]);
  const evidence = readFileSync(join(always, 'runs', readdirSync(join(always, 'runs'))[0]!), 'utf8');
  for (const output of [evidence, JSON.stringify(report)]) {
    expect(output).toContain('public-marker');
    expect(output).not.toContain('private-value');
  }
});
