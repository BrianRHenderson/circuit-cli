import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
beforeAll(() => {
  sandbox = createCliSandbox('circuit-live-config-');
  writeFileSync(join(sandbox.dir, 'scenario.test.js'), `
    import { writeFileSync } from 'node:fs';
    import { test, defineAdapter } from './dist/index.js';
    const bad = defineAdapter({ name: 'offline', capabilities: { tools: 'unavailable', models: 'unavailable' },
      execute: (_, ctx) => { writeFileSync(ctx.mode === 'live' ? 'bad-live-called' : 'bad-called', 'yes'); return 'ok'; } });
    const good = defineAdapter({ name: 'online', capabilities: { tools: 'unavailable', models: 'unavailable', live: true },
      execute: () => { writeFileSync('good-called', 'yes'); return 'ok'; } });
    test('blocked', { mode: 'live', trials: 5 }, async ({ run }) => { await run(bad, { input: null }); });
    test('plain', { mode: 'live' }, async ({ run }) => { await run(() => 'ok', { input: null }); });
    test('unrelated', { mode: 'live' }, async ({ run }) => { await run(good, { input: null }); });
    test('mock', { mode: 'mock' }, async ({ run }) => { await run(bad, { input: null }); });
  `);
}, 60000);
afterAll(() => sandbox?.remove());

function run(...args: string[]) {
  return spawnSync(process.execPath, [sandbox.cli, 'test', 'scenario.test.js', ...args], {
    cwd: sandbox.dir, encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '0' },
  });
}

test('groups live configuration errors and accounts for blocked trials', { timeout: 60000 }, () => {
  const terminal = run();
  expect(terminal.status).toBe(2);
  expect(terminal.stdout).toContain('scenario.test.js');
  expect(terminal.stdout).toContain('5 blocked trials');
  expect(terminal.stdout.match(/Adapter "offline" requires capabilities\.live: true/g)).toHaveLength(1);
  expect(existsSync(join(sandbox.dir, 'good-called'))).toBe(true);
  // The mock test calls the same adapter; its marker confirms mock execution remains available.
  expect(existsSync(join(sandbox.dir, 'bad-called'))).toBe(true);
  expect(existsSync(join(sandbox.dir, 'bad-live-called'))).toBe(false);
  expect(terminal.stdout).toContain('Wrap the function in defineAdapter');
  const junit = run('--reporter', 'junit');
  expect(junit.status).toBe(2);
  expect(junit.stdout).toMatch(/<error type="error">[^<]*Adapter &quot;offline&quot; requires capabilities\.live: true/);
  const json = run('--reporter', 'json');
  expect(json.status).toBe(2);
  const report = JSON.parse(json.stdout);
  const blocked = report.cases.find((c: { name: string }) => c.name === 'blocked');
  expect(blocked.report.trials).toHaveLength(5);
  expect(blocked.report.configurationErrors).toEqual([{ message: 'Adapter "offline" requires capabilities.live: true for live mode.', blockedTrials: 5 }]);
  expect(blocked.message).not.toContain('capabilities.live');
  expect(blocked.report.trials.every((t: { configurationError: boolean; records: unknown[] }) => t.configurationError && !t.records.length)).toBe(true);
  expect(report.cases.find((c: { name: string }) => c.name === 'unrelated').verdict).toBe('pass');
  expect(report.cases.find((c: { name: string }) => c.name === 'mock').verdict).toBe('pass');
});
