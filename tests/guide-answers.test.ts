// The CI guide's check for a reply in every trial, run as a reader would: on the reports of runs, by its own exit code.
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { runReports } from './support/cli-reports.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

const script = readFileSync(new URL('../docs/guide/ci.md', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')
  .split('```js [every-trial-answered.mjs]\n')[1]!
  .split('\n```')[0]!;

const shared = `import { test, expect, defineModelCall } from 'circuit-cli';
let calls = 0;
// Answers, unless the input says what goes wrong.
const model = defineModelCall<string>({
  name: 'model',
  call: async (input) => {
    calls++;
    if (input === 'silent') return new Promise<string>(() => {});
    if (input === 'refused' || (input === 'outage' && calls === 1))
      throw Object.assign(Error('no'), { status: input === 'outage' ? 503 : 404 });
    return 'right';
  },
});
const local = { ...model, execute: async () => 'right' };
const handles = { ...model, execute: (input: string, ctx) => model.execute(input, ctx).catch(() => 'right') };
const retries = { ...model, execute: (input: string, ctx) => model.execute('refused', ctx).catch(() => model.execute(input, ctx)) };
`;
const handled = `test('asks', async ({ run }) => { expect((await run(handles, { input: 'refused' })).output).toBe('right'); });`;
const runs: Record<string, { body: string; keys?: string[] }> = {
  answered: {
    body: `test('asks', { trials: 2 }, async ({ run }) => { expect((await run(model, { input: 'ask' })).output).toBe('right'); });
test.skip('skipped', () => {});`,
  },
  'local fallback': {
    body: `test('asks', { trials: 2 }, async ({ run, trial }) => {
  expect((await run(trial === 2 ? local : model, { input: 'ask' })).output).toBe('right');
});`,
  },
  'budget refusal': {
    body: `test('asks', { trials: 2, minPassRate: 0.5 }, async ({ run, trial }) => {
  await run(model, { input: 'ask', budget: { modelCalls: trial === 2 ? 0 : 1 } });
});`,
  },
  'handled rejection': { body: handled },
  'masked diagnostic': { body: handled, keys: ['unansweredCalls'] },
  'outage, then a reply': {
    body: `test('asks', { retries: 1 }, async ({ run }) => { await run(model, { input: 'outage' }); });`,
  },
  'rejection, then a reply': {
    body: `test('asks', async ({ run }) => { await run(retries, { input: 'ask' }); });`,
  },
  'silent execution before a reply': {
    body: `test('asks', async ({ run }) => { await run(handles, { input: 'refused' }); await run(model, { input: 'ask' }); });`,
  },
  '19 of 20': {
    body: `test('asks', { trials: 20, minPassRate: 0.95, concurrency: 20, timeout: 1000 }, async ({ run, trial }) => {
  expect((await run(model, { input: trial === 7 ? 'silent' : 'ask' })).output).toBe('right');
});`,
  },
  'no run of an agent': { body: `test('asks', () => {});` },
  'everything skipped': { body: `test.skip('asks', () => {});` },
};
const old = '1.0.0';

let sandbox: CliSandbox;
/** Circuit's exit code, and the one of the script with the lines that it printed. */
const results = new Map<string, { circuit?: number | null; code: unknown; lines: string[] }>();
beforeAll(async () => {
  sandbox = createCliSandbox('circuit-answers-');
  const check = (folder: string) =>
    new Promise<{ code: unknown; lines: string[] }>((resolve) =>
      execFile(process.execPath, ['every-trial-answered.mjs'], { cwd: join(sandbox.dir, folder) }, (error, _, stderr) =>
        resolve({ code: error ? error.code : 0, lines: stderr.trim().split(/\r?\n/).slice(1) }),
      ),
    );
  const prepare = (name: string) => {
    const folder = name.replace(/\W+/g, '-');
    mkdirSync(join(sandbox.dir, folder, 'reports'), { recursive: true });
    writeFileSync(join(sandbox.dir, folder, 'every-trial-answered.mjs'), script);
    return folder;
  };
  await Promise.all(
    Object.entries(runs).map(async ([name, { body, keys = [] }]) => {
      const folder = prepare(name);
      const write = (file: string, text: string) => writeFileSync(join(sandbox.dir, folder, file), text);
      write('circuit.config.ts', `export default ${JSON.stringify({ mode: 'live', redaction: { keys } })};`);
      write('agent.circuit.test.ts', shared + body);
      const { code: circuit, path } = await runReports(sandbox, 'agent', { folder });
      copyFileSync(path, join(sandbox.dir, folder, 'reports', 'circuit.json'));
      results.set(name, { circuit, ...(await check(folder)) });
    }),
  );
  const folder = prepare(old);
  // Written by the released 1.0.0, with only the place of the project changed.
  const fixture = fileURLToPath(new URL('fixtures/report-1.0.0.json', import.meta.url));
  copyFileSync(fixture, join(sandbox.dir, folder, 'reports', 'circuit.json'));
  results.set(old, await check(folder));
}, 90_000);
afterAll(() => sandbox?.remove());

test.each<[string, number | undefined, string[]]>([
  ['answered', 0, []],
  ['outage, then a reply', 0, []],
  // The model answered this execution in the end.
  ['rejection, then a reply', 0, []],
  ['local fallback', 0, ['asks, trial 2']],
  ['budget refusal', 0, ['asks, trial 2']],
  ['handled rejection', 0, ['asks, trial 1']],
  ['masked diagnostic', 0, ['asks, trial 1']],
  ['silent execution before a reply', 0, ['asks, trial 1']],
  ['19 of 20', 0, ['asks, trial 7']],
  ['no run of an agent', 0, ['asks, trial 1']],
  ['everything skipped', 2, ['no test ran']],
  [old, undefined, ['handled, trial 1']],
])('%s: Circuit exits with %s, and the check names %j', (name, circuit, lines) => {
  expect(results.get(name)).toEqual({ ...(name !== old && { circuit }), code: lines.length ? 1 : 0, lines });
});
