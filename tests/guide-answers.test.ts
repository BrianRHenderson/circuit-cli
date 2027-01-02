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

const shared = `import { test, expect, defineModelCall, runAgent, type Execution } from 'circuit-cli';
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
// A run outside of \`run\`, which the records have only if the test adds it.
const alone = (agent, input: string) => runAgent(agent, { input, mode: 'live' });
let earlier: Execution;
const retries = { ...model, execute: (input: string, ctx) => model.execute('refused', ctx).catch(() => model.execute(input, ctx)) };
`;
/** A test with a live answer of its own, which the next one uses as a reference. */
const first = `test('answers', async ({ run }) => { earlier = await run(model, { input: 'ask' }); });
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
    body: `test('asks', { trials: 20, minPassRate: 0.95, concurrency: 20 }, async ({ run, trial }) => {
  expect((await run(model, trial === 7 ? { input: 'silent', timeout: 1000 } : { input: 'ask' })).output).toBe('right');
});`,
  },
  'an answer of another test': {
    body: first + `test('asks', ({ records }) => { records.push(earlier); });`,
  },
  'an answer of another test in several trials': {
    body:
      first +
      `test('asks', { trials: 3 }, async ({ run, records, trial }) => {
  records.push(earlier);
  if (trial === 2) await run(model, { input: 'ask' });
});`,
  },
  'an answer of its own and one of another test': {
    body:
      first +
      `test('asks', async ({ run, records }) => { records.push(earlier); await run(model, { input: 'ask' }); });`,
  },
  'an answer and a silent run outside of run': {
    body: `test('asks', { trials: 2 }, async ({ run, trial }) => {
  await run(model, { input: 'ask' });
  expect((await alone(handles, trial === 2 ? 'refused' : 'ask')).output).toBe('right');
});`,
  },
  'an answer and a silent run that the test added': {
    body: `test('asks', async ({ run, records }) => {
  await run(model, { input: 'ask' });
  records.push(await alone(handles, 'refused'));
});`,
    // Without the other evidence, the record still shows it.
    keys: ['unansweredCalls'],
  },
  'an answer and a silent run that failed the trial': {
    body: `test('asks', { trials: 2, minPassRate: 0.5 }, async ({ run, trial }) => {
  await run(model, { input: 'ask' });
  if (trial === 2) await alone(model, 'refused');
});`,
    keys: ['unansweredCalls'],
  },
  'a silent run that only a masked field showed': {
    body: `test('asks', async ({ run }) => { await run(model, { input: 'ask' }); await alone(handles, 'refused'); });`,
    keys: ['unansweredCalls'],
  },
  'an answer of another trial': {
    body: `test('asks', { trials: 2 }, async ({ run, records, trial }) => {
  if (trial === 1) earlier = await run(model, { input: 'ask' });
  else records.push(earlier);
});`,
  },
  'mock mode': {
    body: `test('asks', async ({ run, model: script }) => {
  script.respondWithText('right');
  await run(model, { input: 'ask', mode: 'mock' });
});`,
  },
  'no run of an agent': { body: `test('asks', () => {});` },
  'everything skipped': { body: `test.skip('asks', () => {});` },
};
const old = '1.0.0';
const missing = 'a missing trial';

let sandbox: CliSandbox;
/** Circuit's exit code, and the one of the script with the lines that it printed. */
interface Result {
  circuit?: number | null;
  code: unknown;
  lines: string[];
}
const results = new Map<string, Result>();
beforeAll(async () => {
  sandbox = createCliSandbox('circuit-answers-');
  const check = (folder: string) =>
    new Promise<Result>((resolve) =>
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
  // A trial is missing when the run was stopped, which a test can't time. So this one is taken out of a real report.
  const cut = prepare(missing);
  const report = JSON.parse(readFileSync(join(sandbox.dir, 'answered', 'reports', 'circuit.json'), 'utf8'));
  report.cases.find(({ name }: { name: string }) => name === 'asks').report.trials.pop();
  writeFileSync(join(sandbox.dir, cut, 'reports', 'circuit.json'), JSON.stringify(report));
  results.set(missing, await check(cut));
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
  ['an answer of another test', 0, ['asks, trial 1']],
  ['an answer of another test in several trials', 0, ['asks, trial 1', 'asks, trial 3']],
  ['an answer of its own and one of another test', 0, []],
  ['an answer and a silent run outside of run', 0, ['asks, trial 2']],
  ['an answer and a silent run that the test added', 0, ['asks, trial 1']],
  ['an answer and a silent run that failed the trial', 0, ['asks, trial 2']],
  // The guide names this limit: nothing in the report shows that run.
  ['a silent run that only a masked field showed', 0, []],
  ['mock mode', 0, ['asks, trial 1']],
  ['no run of an agent', 0, ['asks, trial 1']],
  ['everything skipped', 2, ['no test ran']],
  [missing, undefined, ['asks, not every trial ran']],
  [old, undefined, ['handled, trial 1']],
])('%s: Circuit exits with %s, and the check names %j', (name, circuit, lines) => {
  expect(results.get(name)).toEqual({ ...(circuit !== undefined && { circuit }), code: lines.length ? 1 : 0, lines });
});

test('the record of another trial of the same test is refused by the reader, and so by the check', () => {
  const { circuit, code, lines } = results.get('an answer of another trial')!;
  expect([circuit, code]).toEqual([0, 1]);
  expect(lines.join('\n')).toContain("trialId differs from its attempt's trialId");
});
