import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox | undefined;
let dir: string, cli: string, fixture: string, store: string, always: string, notes: string, outside: string, added: string[];
let report: { cases: { name: string; verdict: string; report: { trials: { attempts: { artifacts: string[]; error?: string }[] }[] } }[] };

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
    test('attaches and passes', options, attachTwo);
    test('attaches and fails', options, async (ctx) => {
      await attachTwo(ctx);
      expect(1).toBe(2);
    });
    test('attaches with never', { ...options, artifacts: 'never' }, async (ctx) => {
      await attachTwo(ctx);
      expect(ctx.artifacts).toEqual([]);
    });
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
      appendFileSync(${JSON.stringify(notes)}, 'always ' + artifacts.length + ' ' + readdirSync(${JSON.stringify(join(always,'runs'))}).length + '\\n');
    });
  `,
  );
  writeFileSync(join(dir, 'circuit.config.ts'), "export default { redaction: { secrets: ['private-value'] } };");
  const result = spawnSync(
    process.execPath,
    [cli, 'test', 'scenario.test.js', '--reporter', 'json'],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' } },
  );
  if (!result.stdout.trim()) throw Error(`CLI returned no JSON: ${result.stderr} (status ${result.status})`);
  report = JSON.parse(result.stdout);
  if (!report.cases.length) throw Error("No cases: " + result.stdout.slice(0, 800) + result.stderr.slice(0, 800));
}, 60000);
afterAll(() => sandbox?.remove());

const inputs = (folder: string) =>
  readdirSync(join(folder, 'runs'))
    .map((file) => JSON.parse(readFileSync(join(folder, 'runs', file), 'utf8')).input)
    .sort((a, b) => String(a).localeCompare(String(b)));

test('reports the expected verdicts', () => {
  expect(report.cases.map((c) => [c.name, c.verdict])).toEqual([
    ['passes', 'pass'],
    ['fails', 'fail'],
    ['adds files', 'pass'],
    ['attaches and passes', 'pass'],
    ['attaches and fails', 'fail'],
    ['attaches with never', 'pass'],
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

test('attach keeps a copy of each file as it was, only for an attempt that does not pass', () => {
  const copies = attemptOf('attaches and fails').artifacts;
  expect(copies.map((file) => [basename(file), readFileSync(file, 'utf8')])).toEqual([
    ['log.txt', 'first'],
    ['2-log.txt', 'second'],
  ]);
  expect(attemptOf('attaches and passes').artifacts).toEqual([]);
  // One folder, for the failed attempt.
  expect(readdirSync(join(store, 'attachments'))).toEqual([basename(dirname(copies[0]!))]);
});

test('attach names a file it cannot copy', () => {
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
