import { afterAll, beforeAll, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
beforeAll(() => {
  sandbox = createCliSandbox('circuit-live-config-');
  writeFileSync(
    join(sandbox.dir, 'scenario.test.js'),
    `
    import { writeFileSync } from 'node:fs';
    import { test, defineAdapter } from './dist/index.js';
    const bad = defineAdapter({ name: 'offline', capabilities: { tools: 'unavailable', models: 'unavailable' },
      execute: (_, ctx) => { writeFileSync(ctx.mode === 'live' ? 'bad-live-called' : 'bad-called', 'yes'); return 'ok'; } });
    const good = defineAdapter({ name: 'online', capabilities: { tools: 'unavailable', models: 'unavailable', live: true },
      execute: () => { writeFileSync('good-called', 'yes'); return 'ok'; } });
    test('blocked', { mode: 'live', trials: 5 }, async ({ run, model }) => { model.respondWithText('for mock mode'); await run(bad, { input: null }); });
    test('plain', { mode: 'live' }, async ({ run }) => { await run(() => 'ok', { input: null }); });
    test('unrelated', { mode: 'live' }, async ({ run }) => { await run(good, { input: null }); });
    test('mock', { mode: 'mock' }, async ({ run }) => { await run(bad, { input: null }); });
  `,
  );
  // Tests that catch the configuration error: it must still block them (36-1, 36-3).
  writeFileSync(
    join(sandbox.dir, 'caught.test.js'),
    `
    import { writeFileSync } from 'node:fs';
    import { test, defineAdapter } from './dist/index.js';
    const bad = defineAdapter({ name: 'offline', capabilities: { tools: 'unavailable', models: 'unavailable' },
      execute: () => { writeFileSync('caught-bad-called', 'yes'); return 'ok'; } });
    const good = defineAdapter({ name: 'online', capabilities: { tools: 'unavailable', models: 'unavailable', live: true },
      execute: () => { writeFileSync('disabled-called', 'yes'); return 'ok'; } });
    let caughtStarts = 0, disabledStarts = 0;
    test('caught', { mode: 'live', trials: 5 }, async ({ run }) => {
      writeFileSync('caught-starts', String(++caughtStarts));
      try { await run(bad, { input: null }); } catch {}
    });
    test('disabled', { allowLive: false, trials: 3 }, async ({ run }) => {
      writeFileSync('disabled-starts', String(++disabledStarts));
      try { await run(good, { input: null, mode: 'live' }); } catch {}
    });
    test('mock still runs', { allowLive: false }, async ({ run }) => { await run(good, { input: null }); });
  `,
  );
}, 60000);
afterAll(() => sandbox?.remove());

test('keeps evidence a trial collected before a configuration error', { timeout: 60000 }, () => {
  // A separate file, so its diagnostic does not change the counts asserted for scenario.test.js.
  writeFileSync(
    join(sandbox.dir, 'partial.test.js'),
    `
    import { test, expect, defineAdapter } from './dist/index.js';
    const bad = defineAdapter({ name: 'offline', capabilities: { tools: 'unavailable', models: 'unavailable' }, execute: () => 'ok' });
    const good = defineAdapter({ name: 'online', capabilities: { tools: 'complete', models: 'unavailable', live: true },
      execute: (input) => 'reply to ' + input });
    test('partial', { mode: 'live', trials: 2, concurrency: 1, redaction: { secrets: ['private-value'] } }, async ({ run }) => {
      const first = await run(good, { input: 'start private-value' });
      expect(first).not.toHaveCalledTool('issueRefund');
      await run(bad, { input: first.output });
    });
  `,
  );
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [sandbox.cli, 'test', 'partial.test.js', ...args], {
      cwd: sandbox.dir,
      encoding: 'utf8',
      env: { ...process.env, FORCE_COLOR: '0' },
    });
  const verbose = cli('--verbose');
  expect(verbose.status).toBe(2);
  expect(verbose.stdout).toContain('Trial 1 blocked after 1 execution');
  expect(verbose.stdout).toMatch(/agent\.started → \d+ agent\.completed/);
  expect(verbose.stdout.match(/requires capabilities\.live/g)).toHaveLength(1);
  expect(verbose.stdout).toContain('2 blocked trials');
  expect(verbose.stdout).not.toContain('private-value');
  const json = JSON.parse(cli('--reporter', 'json').stdout);
  const report = json.cases[0].report;
  expect(report.planned).toBe(2);
  expect(report.trials.map((t: { configurationError: boolean }) => t.configurationError)).toEqual([true, true]);
  // The trial that ran keeps its record and finding; the synthetic blocked trial has none.
  expect(report.trials[0].attempts[0].records).toHaveLength(1);
  expect(report.trials[0].attempts[0].findings.some((f: { verdict: string }) => f.verdict === 'pass')).toBe(true);
  expect(report.trials[1].attempts[0].records).toHaveLength(0);
  expect(report.configurationErrors).toEqual([
    { message: 'Adapter "offline" requires capabilities.live: true for live mode.', blockedTrials: 2 },
  ]);
  expect(JSON.stringify(json)).not.toContain('private-value');
  const junit = cli('--reporter', 'junit').stdout;
  expect(junit).toMatch(/<error type="error">[^<]*requires capabilities\.live/);
  expect(junit).toContain('agent.completed');
  expect(junit).not.toContain('private-value');
});

function run(...args: string[]) {
  return spawnSync(process.execPath, [sandbox.cli, 'test', 'scenario.test.js', ...args], {
    cwd: sandbox.dir,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
  });
}

test('groups live configuration errors and accounts for blocked trials', { timeout: 60000 }, () => {
  const terminal = run();
  expect(terminal.status).toBe(2);
  expect(terminal.stdout).toContain('scenario.test.js');
  expect(terminal.stdout).toContain('5 blocked trials');
  // The script is for mock mode; a refused live run doesn't make it an unused reply.
  expect(terminal.stdout).not.toContain('unused scripted replies');
  expect(terminal.stdout.match(/Adapter "offline" requires capabilities\.live: true/g)).toHaveLength(1);
  expect(existsSync(join(sandbox.dir, 'good-called'))).toBe(true);
  // The mock test calls the same adapter; its marker confirms mock execution remains available.
  expect(existsSync(join(sandbox.dir, 'bad-called'))).toBe(true);
  expect(existsSync(join(sandbox.dir, 'bad-live-called'))).toBe(false);
  expect(terminal.stdout).toContain('Wrap the function in defineAdapter');
  const junit = run('--reporter', 'junit');
  expect(junit.status).toBe(2);
  expect(junit.stdout).toMatch(
    /<error type="error">[^<]*Adapter &quot;offline&quot; requires capabilities\.live: true/,
  );
  const json = run('--reporter', 'json');
  expect(json.status).toBe(2);
  const report = JSON.parse(json.stdout);
  const blocked = report.cases.find((c: { name: string }) => c.name === 'blocked');
  expect(blocked.report.trials).toHaveLength(5);
  expect(blocked.report.configurationErrors).toEqual([
    { message: 'Adapter "offline" requires capabilities.live: true for live mode.', blockedTrials: 5 },
  ]);
  expect(blocked.message).not.toContain('capabilities.live');
  expect(
    blocked.report.trials.every(
      (t: { configurationError: boolean; attempts: { records: unknown[] }[] }) =>
        t.configurationError && !t.attempts[0]!.records.length,
    ),
  ).toBe(true);
  expect(report.cases.find((c: { name: string }) => c.name === 'unrelated').verdict).toBe('pass');
  expect(report.cases.find((c: { name: string }) => c.name === 'mock').verdict).toBe('pass');
});

test('a configuration error the test catches still blocks its trials', { timeout: 60000 }, () => {
  const json = spawnSync(process.execPath, [sandbox.cli, 'test', 'caught.test.js', '--reporter', 'json'], {
    cwd: sandbox.dir,
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
  });
  expect(json.status).toBe(2);
  const report = JSON.parse(json.stdout);
  const byName = (name: string) => report.cases.find((c: { name: string }) => c.name === name);
  expect(byName('caught').verdict).toBe('error');
  expect(byName('caught').report.configurationErrors).toEqual([
    { message: 'Adapter "offline" requires capabilities.live: true for live mode.', blockedTrials: 5 },
  ]);
  expect(byName('disabled').verdict).toBe('error');
  expect(byName('disabled').report.configurationErrors).toEqual([
    { message: 'Live dependencies are disabled by configuration.', blockedTrials: 3 },
  ]);
  expect(byName('mock still runs').verdict).toBe('pass');
  // Only the first trial of each started; no invalid live call was made.
  expect(readFileSync(join(sandbox.dir, 'caught-starts'), 'utf8')).toBe('1');
  expect(readFileSync(join(sandbox.dir, 'disabled-starts'), 'utf8')).toBe('1');
  expect(existsSync(join(sandbox.dir, 'caught-bad-called'))).toBe(false);
});
