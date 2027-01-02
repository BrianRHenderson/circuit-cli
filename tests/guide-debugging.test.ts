// What the redaction guide says about looking into a run and sharing its report.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import { runAgent, type ExecutionError } from '../src/index.js';
import type { RunReport } from '../src/run-report.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
beforeAll(() => {
  sandbox = createCliSandbox('circuit-debugging-');
  writeFileSync(join(sandbox.dir, 'circuit.config.ts'), "export default { redaction: { secrets: ['hush'] } };");
  writeFileSync(
    join(sandbox.dir, 'talk.circuit.test.js'),
    `import { expect, test } from './dist/index.js';
     const talk = (who) => { console.log('LOG hush ' + who); console.error('ERROR hush ' + who); };
     test('passes', async ({ run }) => { await run(() => talk('agent'), { input: 'hush' }); talk('test'); });
     test('fails', async ({ run }) => {
       await run(() => { talk('agent'); throw Error('no hush'); }, { input: 'hush' });
     });
     test('writes', () => { process.stdout.write('RAW hush'); });`,
  );
}, 60_000);
afterAll(() => sandbox?.remove());
// Each run starts several processes.
const timeout = 60_000;
/**
 * The project's folder, by its full name. Windows can have a short one too, such as `RUNNER~1` in CI. Reports have
 * the full one, and from a folder with the short one the terminal shows whole paths, as it did in 1.0.0.
 */
const home = () => realpathSync.native(sandbox.dir);
const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [sandbox.cli, ...args], {
    cwd: home(),
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { status, stdout, stderr };
};

test.each([[[]], [['--verbose']], [['--silent=false']]])(
  'no console output is shown, with %j',
  { timeout },
  (flags) => {
    const { status, stdout, stderr } = run('test', '-t', 'passes|fails', ...flags);
    expect(status).toBe(1);
    expect(stdout).toMatch(/^PASS passes/m);
    expect(stdout).toMatch(/^FAIL fails/m);
    expect(stdout + stderr).not.toMatch(/LOG|ERROR|hush/);
  },
);

test('the evidence file that the terminal names has what happened, redacted', { timeout }, () => {
  const file = run('test', '-t', 'fails').stdout.match(/Evidence (\S+)/)![1]!;
  const { status, stdout } = run('inspect', file);
  expect(status).toBe(0);
  expect(stdout).toContain('no [REDACTED]');
  expect(stdout).not.toContain('hush');
});

test(
  'what a test writes to stdout itself is neither hidden nor redacted, and breaks a report there',
  { timeout },
  () => {
    const printed = run('test', '-t', 'writes', '--reporter', 'json').stdout;
    expect(printed).toContain('RAW hush');
    expect(() => JSON.parse(printed) as unknown).toThrow();
    run('test', '-t', 'writes', '--output', 'json=report.json');
    expect(JSON.parse(readFileSync(join(sandbox.dir, 'report.json'), 'utf8'))).toMatchObject({ version: 2 });
  },
);

test('a report has whole paths where the guide says, and the terminal does not', { timeout }, () => {
  const reports = ['--output', 'json=paths.json', '--output', 'junit=paths.xml', '--reporter', 'terminal'];
  const { stdout } = run('test', '-t', 'fails', ...reports);
  const slashes = (text: string) => text.replaceAll('\\\\', '/').replaceAll('\\', '/');
  const folder = slashes(home());
  const report = JSON.parse(readFileSync(join(sandbox.dir, 'paths.json'), 'utf8')) as RunReport;
  const item = report.cases.find(({ name }) => name === 'fails')!;
  expect(slashes(item.location)).toContain(folder + '/talk.circuit.test.js:');
  expect(slashes(item.report!.trials[0]!.attempts[0]!.records[0]!.error!.stack!)).toContain(folder);
  expect(slashes(readFileSync(join(sandbox.dir, 'paths.xml'), 'utf8'))).toContain(`classname="${folder}/`);
  expect(stdout).toContain('FAIL fails (talk.circuit.test.js:');
  for (const name of [folder, slashes(sandbox.dir)]) expect(slashes(stdout)).not.toContain(name);
});

test('a hidden accessor is refused without running it, and a copy of the visible properties is accepted', async () => {
  const Decision = z.object({ room: z.string() });
  const schema = z.toJSONSchema(Decision);
  let ran = false;
  const hidden = Object.defineProperty({ type: 'object' }, '~standard', { get: () => (ran = true) });
  for (const input of [schema, hidden]) {
    const error = await runAgent(() => 'ok', { input }).then(
      () => undefined,
      (thrown: ExecutionError) => thrown,
    );
    expect(error?.message).toContain('hidden property or accessor ~standard');
  }
  expect(ran).toBe(false);
  const record = await runAgent(() => 'ok', { input: { ...schema } });
  expect(record.input).toMatchObject({ type: 'object', properties: { room: { type: 'string' } } });
});
