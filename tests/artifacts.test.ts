import { afterAll, beforeAll, expect, test } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

let dir: string, cli: string, fixture: string, store: string, notes: string;
let report: { cases: { name: string; verdict: string }[] };

beforeAll(() => {
  dir = mkdtempSync(join(process.cwd(), '.artifacts-test-'));
  writeFileSync(join(dir, 'package.json'), readFileSync('package.json'));
  cli = join(dir, 'dist', 'cli.js');
  fixture = join(dir, 'scenario.test.js');
  store = join(dir, 'store');
  notes = join(dir, 'notes');
  execFileSync(process.execPath, [
    join(process.cwd(), 'node_modules/typescript/bin/tsc'),
    '-p',
    'tsconfig.json',
    '--outDir',
    join(dir, 'dist'),
  ]);
  writeFileSync(
    fixture,
    `
    import { expect } from 'vitest';
    import { test } from './dist/index.js';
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
  `,
  );
  const result = spawnSync(
    process.execPath,
    [cli, 'test', relative(process.cwd(), fixture), '--reporter', 'json'],
    { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' } },
  );
  if (!result.stdout.trim()) throw Error(`CLI returned no JSON: ${result.stderr} (status ${result.status})`);
  report = JSON.parse(result.stdout);
}, 60000);
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('on-failure artifacts are written only for failing trials, after the verdict', () => {
  expect(report.cases.map((c) => c.verdict)).toEqual(['pass', 'fail']);
  expect(readFileSync(notes, 'utf8').trim()).toBe('mid-trial 0');
  expect(existsSync(store)).toBe(true);
  const files = readdirSync(store);
  expect(files).toHaveLength(1);
  const saved = JSON.parse(readFileSync(join(store, files[0]!), 'utf8'));
  expect(saved.input).toBe(2);
});
