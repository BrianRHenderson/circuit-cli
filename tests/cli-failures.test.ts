import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { TestReport } from '../src/index.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

// What a CI job sees of a run that is incomplete or failed: the exit status of the process, apart from
// what its reports say. Nothing here calls a provider.
const files = {
  'circuit.config.mjs': `export default {
    include: ['*.case.js'],
    redaction: { keys: ['customerNote'], secrets: ['EXPLICIT-MARKER'] },
  };`,
  'control.case.js': `
    import { expect, test } from './dist/index.js';
    test('passes', async ({ run }) => { expect((await run(() => 'ok', { input: 1 })).output).toBe('ok'); });
    test.skip('left out', () => {});`,
  'skipped.case.js': `
    import { test } from './dist/index.js';
    test.skip('one', () => {});
    test.skip('two', () => {});`,
  'interrupted.case.js': `
    import { generateText } from 'ai';
    import { APICallError } from '@ai-sdk/provider';
    import { wrapAiAgent } from './dist/ai.js';
    import { test } from './dist/index.js';
    const agent = (outages, wrap = (error) => error) => {
      let calls = 0;
      const live = {
        specificationVersion: 'v3', provider: 'local', modelId: 'capped', supportedUrls: {},
        async doGenerate() {
          if (calls++ < outages)
            throw new APICallError({
              message: 'busy', url: 'http://localhost', requestBodyValues: {}, statusCode: 503,
              responseHeaders: { 'retry-after-ms': '0' },
            });
          return {
            content: [{ type: 'text', text: 'Half an ans' }], warnings: [],
            finishReason: { unified: 'length', raw: 'length' },
            usage: { inputTokens: { total: 4 }, outputTokens: { total: 2 } },
          };
        },
      };
      const run = (_, { model }) =>
        generateText({ model, prompt: 'hi' }).then(({ text }) => text, (error) => { throw wrap(error); });
      return wrapAiAgent({ name: 'capped', live, run });
    };
    const options = { mode: 'live', retries: 2, minPassRate: 0 };
    test('directly', options, ({ run }) => run(agent(0), { input: 1 }));
    test('as a cause', options, ({ run }) => run(agent(0, (cause) => Error('No answer', { cause })), { input: 1 }));
    test('after an outage', options, ({ run }) => run(agent(1), { input: 1 }));`,
  'capture.case.js': `
    import { test } from './dist/index.js';
    test('not JSON', { minPassRate: 0 }, ({ run }) => run(() => ({ total: () => 1 }), { input: 1 }).catch(() => {}));`,
  'coverage.case.js': `
    import { expect, test } from './dist/index.js';
    test('unseen tools', async ({ run }) => {
      expect(await run(() => 'ok', { input: 1 })).not.toHaveCalledTool('refund');
    });`,
  'budget.case.js': `
    import { defineAdapter, test } from './dist/index.js';
    const agent = defineAdapter({
      name: 'loop', capabilities: { tools: 'unavailable', models: 'complete' },
      async execute(_, { callModel }) {
        await callModel('first');
        return callModel('second').then(() => 'done', () => 'gave up quietly');
      },
    });
    test('caught', { budget: { modelCalls: 1 } }, async ({ run, model }) => {
      model.respondWithText('a');
      model.respondWithText('b');
      await run(agent, { input: 1 });
    });`,
  'secrets.case.js': `
    import { defineAdapter, expect, InfrastructureError, test } from './dist/index.js';
    const input = {
      question: 'Where is my parcel?', apiKey: 'KEY-MARKER ONE-TAIL', customerNote: 'KEY-MARKER TWO-TAIL',
      message: 'I am EXPLICIT-MARKER',
    };
    const told = 'Refused by the shop: ' + JSON.stringify(input);
    test('assertion', async ({ run }) => {
      const { output } = await run((value) => value, { input });
      expect(output.question, told).toBe('something else');
    });
    test('compared', async ({ run }) => {
      const { output } = await run((value) => value, { input });
      expect({ customerNote: output.customerNote }).toEqual({ customerNote: 'KEY-MARKER THREE-TAIL' });
    });
    test('agent', ({ run }) => run(() => { throw Error(told); }, { input }));
    test('outage', ({ run }) => run(() => { throw new InfrastructureError(told); }, { input }));
    test('capture', ({ run }) => run(() => ({ 'EXPLICIT-MARKER': undefined }), { input }));
    test('encoded', async ({ run, model }) => {
      const adapter = defineAdapter({
        name: 'encoded', capabilities: { tools: 'unavailable', models: 'complete' },
        execute: (value, { callModel }) => callModel(JSON.stringify(value)),
      });
      model.respondWithText(told);
      const record = await run(adapter, { input });
      expect(record).toHaveModelCallsAtMost(0);
    });`,
  // A file where a folder is needed, which fails on every system.
  'EXPLICIT-MARKER': '',
};

interface Result {
  status: unknown;
  stdout: string;
  stderr: string;
}
let sandbox: CliSandbox | undefined;
const results: Record<string, Result> = {};
const inSandbox = (...path: string[]) => join(sandbox!.dir, ...path);
const runs = {
  control: ['control.case.js'],
  skipped: ['skipped.case.js'],
  interrupted: ['interrupted.case.js'],
  capture: ['capture.case.js'],
  coverage: ['coverage.case.js'],
  budget: ['budget.case.js'],
  'budget and coverage': ['budget.case.js', 'coverage.case.js'],
  'capture, budget and coverage': ['capture.case.js', 'budget.case.js', 'coverage.case.js'],
};

beforeAll(async () => {
  sandbox = createCliSandbox('circuit-failures-');
  for (const [name, text] of Object.entries(files)) writeFileSync(inSandbox(name), text);
  const run = (name: string, args: string[]) =>
    new Promise<void>((resolve) =>
      execFile(
        process.execPath,
        [sandbox!.cli, 'test', ...args],
        { cwd: sandbox!.dir, env: { ...process.env, NO_COLOR: '1' }, maxBuffer: 10_000_000 },
        (error, stdout, stderr) => {
          results[name] = { status: error ? error.code : 0, stdout, stderr };
          resolve();
        },
      ),
    );
  const waiting: [string, string[]][] = [
    ...Object.entries(runs).map(([name, args]) => [name, [...args, '--reporter', 'json']] as [string, string[]]),
    ['secrets', ['secrets.case.js', '--output', 'json=secrets.json', '--output', 'junit=secrets.xml']],
    ['unwritten', ['control.case.js', '--output', 'json=EXPLICIT-MARKER/r.json', '--output', 'junit=r.xml']],
  ];
  // Each run starts several processes, so only a few go at once.
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await run(...next);
  };
  await Promise.all([worker(), worker(), worker()]);
}, 180_000);
afterAll(() => sandbox?.remove());

const cases = (name: string) => {
  const report = JSON.parse(results[name]!.stdout) as {
    exitCode: number;
    cases: { name: string; verdict: string; report: TestReport }[];
  };
  expect(report.exitCode).toBe(results[name]!.status);
  return report.cases;
};

test.each([
  ['control', 0, ['pass', 'skip']],
  ['skipped', 2, ['skip', 'skip']],
  ['interrupted', 2, ['error', 'error', 'error']],
  ['capture', 2, ['error']],
  ['coverage', 3, ['inconclusive']],
  ['budget', 1, ['fail']],
  ['budget and coverage', 1, ['fail', 'inconclusive']],
  ['capture, budget and coverage', 2, ['error', 'fail', 'inconclusive']],
])('%s: the process exits with %i', (name, status, verdicts) => {
  expect(results[name]!.status, results[name]!.stderr).toBe(status);
  expect(
    cases(name)
      .map(({ verdict }) => verdict)
      .sort(),
  ).toEqual(verdicts);
});

test('an interrupted generation keeps its usage, has one attempt and no conclusive trial', () => {
  for (const { name, report } of cases('interrupted')) {
    expect(report, name).toMatchObject({ errors: 1, failed: 0, conclusiveSuccessInterval: null });
    expect(report.trials[0]!.attempts, name).toHaveLength(1);
    const events = report.trials[0]!.attempts[0]!.records[0]!.events;
    expect(events, name).toContainEqual(
      expect.objectContaining({ type: 'model.failed', usage: expect.objectContaining({ tokens: 6 }) }),
    );
  }
});

test('a fault that the test or the agent caught still names its origin', () => {
  expect(cases('capture')[0]!.report.trials[0]).toMatchObject({ evidenceError: { path: '$.total' } });
  expect(cases('budget')[0]!.report.trials[0]!.error).toContain('budget.modelCalls 1 reached');
});

test('a report that cannot be written exits with 2 and leaves the other one', () => {
  const { status, stderr, stdout } = results.unwritten!;
  expect(status).toBe(2);
  expect(stderr).toContain('The json report was not written: ');
  expect(stdout + stderr).not.toContain('EXPLICIT-MARKER');
  expect(readFileSync(inSandbox('r.xml'), 'utf8')).toContain('status="pass"');
});

test('neither kind of secret leaves a failed run, and the reason for the failure does', () => {
  const { status, stdout, stderr } = results.secrets!;
  expect(status, stderr).toBe(2);
  const folder = inSandbox('.circuit', 'runs');
  const saved = readdirSync(folder)
    .map((file) => readFileSync(join(folder, file), 'utf8'))
    .filter((text) => text.includes('Where is my parcel?'));
  expect(saved).toHaveLength(6);
  const outputs = {
    stdout,
    stderr,
    json: readFileSync(inSandbox('secrets.json'), 'utf8'),
    junit: readFileSync(inSandbox('secrets.xml'), 'utf8'),
    saved: saved.join('\n'),
  };
  for (const [name, text] of Object.entries(outputs)) expect(text, name).not.toMatch(/(KEY|EXPLICIT)-MARKER/);
  for (const [name, text] of Object.entries(outputs)) expect(text, name).not.toMatch(/(ONE|TWO|THREE)-TAIL/);
  for (const name of ['stdout', 'json', 'junit', 'saved'] as const) {
    expect(outputs[name], name).toContain('Refused by the shop');
    expect(outputs[name], name).toContain('Where is my parcel?');
  }
  expect(JSON.parse(outputs.json).cases.map((c: { verdict: string }) => c.verdict)).toEqual([
    'fail',
    'fail',
    'fail',
    'error',
    'error',
    'fail',
  ]);
});
