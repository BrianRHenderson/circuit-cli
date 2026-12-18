import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox | undefined;
let dir: string, cli: string, fixture: string, store: string, always: string, notes: string;
let report: { cases: { name: string; verdict: string }[] };

beforeAll(() => {
  sandbox = createCliSandbox('circuit-artifacts-');
  ({ dir, cli } = sandbox);
  fixture = join(dir, 'scenario.test.js');
  store = join(dir, 'store');
  always = join(dir, 'always');
  notes = join(dir, 'notes');
  writeFileSync(
    fixture,
    `
    import { expect } from 'vitest';
    import { test, InfrastructureError } from './dist/index.js';
    import { appendFileSync, existsSync, readdirSync } from 'node:fs';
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
      appendFileSync(${JSON.stringify(notes)}, 'always ' + artifacts.length + ' ' + readdirSync(${JSON.stringify(always)}).length + '\\n');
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
  readdirSync(folder)
    .map((file) => JSON.parse(readFileSync(join(folder, file), 'utf8')).input)
    .sort((a, b) => String(a).localeCompare(String(b)));

test('reports the expected verdicts', () => {
  expect(report.cases.map((c) => [c.name, c.verdict])).toEqual([
    ['passes', 'pass'],
    ['fails', 'fail'],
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

test('always writes each record as soon as it is captured', () => {
  expect(readFileSync(notes, 'utf8')).toContain('always 1 1');
  expect(inputs(always)).toEqual([3]);
  const evidence = readFileSync(join(always, readdirSync(always)[0]!), 'utf8');
  for (const output of [evidence, JSON.stringify(report)]) {
    expect(output).toContain('public-marker');
    expect(output).not.toContain('private-value');
  }
});
