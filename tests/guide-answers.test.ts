// The CI guide's check for a reply in every trial, run as a reader would: on the reports of runs, by its own exit code.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { runReports, type CliReports } from './support/cli-reports.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

const script = readFileSync(new URL('../docs/guide/ci.md', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')
  .split('```js [every-trial-answered.mjs]\n')[1]!
  .split('\n```')[0]!;

/** Every scenario is a test of one project, so they have one report. Each also passes in Circuit. */
const suite = `import { test, expect, defineModelCall, runAgent, type Execution } from 'circuit-cli';
let down = true;
// Answers, unless the input says what goes wrong.
const model = defineModelCall<string>({
  name: 'model',
  call: async (input) => {
    if (input === 'silent') return new Promise<string>(() => {});
    if (input === 'refused') throw Object.assign(Error('no'), { status: 404 });
    if (input === 'outage' && down) { down = false; throw Object.assign(Error('no'), { status: 503 }); }
    return 'right';
  },
});
const ask = { input: 'ask' };
const local = { ...model, execute: async () => 'right' };
const handles = { ...model, execute: (input: string, ctx) => model.execute(input, ctx).catch(() => 'right') };
const retries = { ...model, execute: (input: string, ctx) => model.execute('refused', ctx).catch(() => model.execute(input, ctx)) };
// A run outside of \`run\`, which the records have only if the test adds it.
const alone = (agent, input: string) => runAgent(agent, { input, mode: 'live' });
const masked = { redaction: { keys: ['unansweredCalls'] } };
let earlier: Execution;

test('answered', { trials: 2 }, async ({ run }) => { earlier = await run(model, ask); });
test('outage, then a reply', { retries: 1 }, async ({ run }) => { await run(model, { input: 'outage' }); });
test('rejection, then a reply', async ({ run }) => { await run(retries, ask); });
test('its own answer and a reference', async ({ run, records }) => { records.push(earlier); await run(model, ask); });
test('a silent run that only a masked field showed', masked, async ({ run }) => {
  await run(model, ask);
  await alone(handles, 'refused');
});

test('local fallback', { trials: 2 }, async ({ run, trial }) => { await run(trial === 2 ? local : model, ask); });
test('budget refusal', { trials: 2, minPassRate: 0.5 }, async ({ run, trial }) => {
  await run(model, { input: 'ask', budget: { modelCalls: trial === 2 ? 0 : 1 } });
});
test('handled rejection', async ({ run }) => { await run(handles, { input: 'refused' }); });
test('masked diagnostic', masked, async ({ run }) => { await run(handles, { input: 'refused' }); });
test('silent run before a reply', async ({ run }) => { await run(handles, { input: 'refused' }); await run(model, ask); });
test('a reference in several trials', { trials: 3 }, async ({ run, records, trial }) => {
  records.push(earlier);
  if (trial === 2) await run(model, ask);
});
test('silent outside of run', { trials: 2 }, async ({ run, trial }) => {
  await run(model, ask);
  await alone(handles, trial === 2 ? 'refused' : 'ask');
});
// Without the other evidence, the record of the run or the failure of the trial still shows it.
test('silent and added by the test', masked, async ({ run, records }) => {
  await run(model, ask);
  records.push(await alone(handles, 'refused'));
});
test('silent and failed the trial', { trials: 2, minPassRate: 0.5, ...masked }, async ({ run, trial }) => {
  await run(model, ask);
  if (trial === 2) await alone(model, 'refused');
});
test('19 of 20', { trials: 20, minPassRate: 0.95, concurrency: 20 }, async ({ run, trial }) => {
  expect((await run(model, trial === 7 ? { input: 'silent', timeout: 1000 } : ask)).output).toBe('right');
});
test('mock mode', async ({ run, model: script }) => { script.respondWithText('right'); await run(model, { input: 'ask', mode: 'mock' }); });
test('no run of an agent', () => {});
test.skip('skipped', () => {});
`;
/** The trials that the check has to name. The last accepted one is a limit that the guide states. */
const scenarios: [name: string, trials: number[]][] = [
  ['answered', []],
  ['outage, then a reply', []],
  ['rejection, then a reply', []],
  ['its own answer and a reference', []],
  ['a silent run that only a masked field showed', []],
  ['local fallback', [2]],
  ['budget refusal', [2]],
  ['handled rejection', [1]],
  ['masked diagnostic', [1]],
  ['silent run before a reply', [1]],
  ['a reference in several trials', [1, 3]],
  ['silent outside of run', [2]],
  ['silent and added by the test', [1]],
  ['silent and failed the trial', [2]],
  ['19 of 20', [7]],
  ['mock mode', [1]],
  ['no run of an agent', [1]],
];

let sandbox: CliSandbox;
let circuit: CliReports;
/** Runs the script on a report, and returns its exit code with what it printed. */
function check(report: unknown) {
  writeFileSync(join(sandbox.dir, 'reports', 'circuit.json'), JSON.stringify(report));
  const { status, stderr } = spawnSync(process.execPath, ['every-trial-answered.mjs'], {
    cwd: sandbox.dir,
    encoding: 'utf8',
  });
  const [title, ...lines] = stderr.trim().split(/\r?\n/);
  return { status, title, lines };
}
/** The real report with some of its tests only, and maybe a change that no test can make happen. */
function reportOf(names: string[], edit: (cases: any[]) => void = () => {}) {
  const report = structuredClone(circuit.report);
  report.cases = report.cases.filter(({ name }) => names.includes(name));
  expect(report.cases).toHaveLength(names.length);
  edit(report.cases);
  return report;
}
beforeAll(async () => {
  sandbox = createCliSandbox('circuit-answers-');
  mkdirSync(join(sandbox.dir, 'reports'));
  writeFileSync(join(sandbox.dir, 'every-trial-answered.mjs'), script);
  writeFileSync(join(sandbox.dir, 'circuit.config.ts'), "export default { mode: 'live' };");
  writeFileSync(join(sandbox.dir, 'agent.circuit.test.ts'), suite);
  circuit = await runReports(sandbox, 'agent');
}, 60_000);
afterAll(() => sandbox?.remove());

test('Circuit itself passes every scenario', () => {
  expect(circuit.code).toBe(0);
  const verdicts = circuit.report.cases.map(({ name, verdict }) => [name, verdict]);
  expect(verdicts).toEqual([...scenarios.map(([name]) => [name, 'pass']), ['skipped', 'skip']]);
});

test('the check names each trial without an answer of its own, and no other', () => {
  const { status, title, lines } = check(circuit.report);
  expect([status, title]).toEqual([1, 'No proof of a model reply:']);
  expect(lines).toEqual(scenarios.flatMap(([name, trials]) => trials.map((trial) => `${name}, trial ${trial}`)));
});

test('it passes when every trial has one', () => {
  const answered = scenarios.filter(([, trials]) => !trials.length).map(([name]) => name);
  expect(check(reportOf([...answered, 'skipped']))).toEqual({ status: 0, title: '', lines: [] });
});

test('it fails for a run without a test, and for a trial that never ran', () => {
  expect(check(reportOf(['skipped']))).toMatchObject({ status: 1, lines: ['no test ran'] });
  const cut = reportOf(['answered'], ([item]) => item.report.trials.pop());
  expect(check(cut)).toMatchObject({ status: 1, lines: ['answered, not every trial ran'] });
});

test('the reader, and so the check, refuses the answer of another trial of the same test', () => {
  const copied = reportOf(['answered'], ([{ report }]) => {
    const [first, second] = report.trials;
    second.attempts[0].records = first.attempts[0].records;
  });
  const { status, lines } = check(copied);
  expect(status).toBe(1);
  expect(lines.join('\n')).toContain("trialId differs from its attempt's trialId");
});

test('it reads the answers in a report that the released 1.0.0 wrote', () => {
  // Only the place of the project is changed in it.
  const old = JSON.parse(readFileSync(new URL('fixtures/report-1.0.0.json', import.meta.url), 'utf8'));
  expect(old.cases.map(({ name }: { name: string }) => name)).toEqual(['answered', 'handled']);
  expect(check(old)).toMatchObject({ status: 1, lines: ['handled, trial 1'] });
});
