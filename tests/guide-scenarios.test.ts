// The guide's own examples, run as a reader would: the same scenarios for two models, and what a run prints and saves.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { commandHelp } from '../src/cli-help.js';
import { reportCommand } from '../src/commands/report.js';
import { mapConcurrently } from '../src/concurrency.js';
import { pairReports, parseReport, type SavedReport } from '../src/report.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

const guide = (name: string) =>
  readFileSync(new URL(`../docs/guide/${name}.md`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
/** The code block of a guide whose label starts with `label`. */
function block(name: string, label: string) {
  const start = guide(name).split('```ts [' + label + ']\n')[1];
  if (!start) throw Error(`No block ${label} in ${name}.`);
  return start.split('\n```')[0]!;
}

interface Result {
  code: unknown;
  stdout: string;
  stderr: string;
}
let sandbox: CliSandbox;
const inSandbox = (...path: string[]) => join(sandbox.dir, ...path);
const cli = (args: string[], env: Record<string, string> = {}) =>
  new Promise<Result>((resolve) =>
    execFile(
      process.execPath,
      [sandbox.cli, ...args],
      { cwd: sandbox.dir, env: { ...process.env, NO_COLOR: '1', ...env }, windowsHide: true, maxBuffer: 10_000_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
    ),
  );
const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: 'r' + index,
    request: 'Request ' + index,
    room: 'Room ' + index,
  }));
const changed = rows(3).map((row, index) => (index ? row : { ...row, request: 'Reworded' }));

/** One run of the suite for a model. `evals` is the guide's code before or after the change. */
const runs: Record<string, [evals: 'before' | 'after', model: string, requests: object[]]> = {
  'before, a': ['before', 'a', rows(3)],
  'before, b': ['before', 'b', rows(3)],
  'four, a': ['after', 'a', rows(3)],
  'four, b': ['after', 'b', rows(3)],
  'ten, a': ['after', 'a', rows(9)],
  'ten, b': ['after', 'b', rows(9)],
  'without a row, b': ['after', 'b', rows(2)],
  'with another request, b': ['after', 'b', changed],
};
const reports: Record<string, SavedReport> = {};
const fileOf = (name: string) => name.replace(/\W+/g, '-') + '.json';
const models = { experiment: ['requestedModel'] } as const;

beforeAll(async () => {
  sandbox = createCliSandbox('circuit-guide-');
  const write = (path: string, text: string) => {
    mkdirSync(join(inSandbox(path), '..'), { recursive: true });
    writeFileSync(inSandbox(path), text);
  };
  for (const version of ['before', 'after'] as const)
    // Each in a project of its own, with the file at the same place.
    for (const [path, text] of Object.entries({
      'circuit.config.ts': 'export default {};',
      'evals/rooms.circuit.test.ts': block('ci', `evals/rooms.circuit.test.ts, ${version}`),
      'src/requests.ts': 'export const requests = JSON.parse(process.env.REQUESTS!);',
      'src/planner.ts': `import { defineModelCall } from 'circuit-cli';
export const planner = (model: string) => defineModelCall<string>({
  name: 'planner',
  call: async (prompt) => (model ? String(prompt).replace('Request', 'Room').replace('A quiet room for two', 'Ash') : ''),
});`,
    }))
      write(join(version, path), text);
  await mapConcurrently(Object.entries(runs), 3, async ([name, [version, model, requests]]) => {
    const config = ['--root', version, '--circuit-config', `${version}/circuit.config.ts`];
    const result = await cli(['test', ...config, '--output', 'json=' + fileOf(name)], {
      AGENT_MODEL: model,
      REQUESTS: JSON.stringify(requests),
    });
    try {
      reports[name] = parseReport(JSON.parse(readFileSync(inSandbox(fileOf(name)), 'utf8')));
    } catch (error) {
      throw Error(`${name}: exit ${String(result.code)}\n${result.stdout}\n${result.stderr}`, { cause: error });
    }
  });
}, 120_000);
afterAll(() => sandbox?.remove());

const statuses = (before: string, after: string, options: Parameters<typeof pairReports>[2] = models) =>
  pairReports(reports[before]!, reports[after]!, options).summary.cases;
/** Written here on purpose: Circuit's own functions would repeat its mistakes. */
const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const idOf = (caseId: string) => sha256(['', 'evals/rooms.circuit.test.ts', caseId]);

describe('the same scenarios for two models', () => {
  test('have nothing in common with the model in their titles', () => {
    expect(statuses('before, a', 'before, b')).toMatchObject({ matched: 0, added: 4, removed: 4 });
  });

  test.each([
    ['four', 3],
    ['ten', 9],
  ])('all %s are paired after the change, with the declared IDs and fixtures', (name, count) => {
    const { pairs, summary } = pairReports(reports[name + ', a']!, reports[name + ', b']!, models);
    expect(summary.cases).toMatchObject({ matched: count + 1, changed: 0, uncertain: 0, added: 0, removed: 0 });
    expect(summary).toMatchObject({ before: { passRate: 1 }, after: { passRate: 1 }, passRateChange: 0 });
    for (const { allowed } of pairs) expect(allowed).toContain('requestedModel');
    const declared = new Map([
      [idOf('quiet-room'), sha256('A quiet room for two')],
      ...rows(count).map(({ id, request, room }) => [idOf('finds a room for $id ' + id), sha256({ id, request, room })] as const), // prettier-ignore
    ]);
    for (const model of ['a', 'b'])
      expect(new Map(reports[`${name}, ${model}`]!.cases.map((item) => [item.id, item.fixtureHash]))).toEqual(declared);
  });

  test('are not paired without the declared change, without a row, or with another request', () => {
    expect(statuses('four, a', 'four, b', {})).toMatchObject({ matched: 0, changed: 4 });
    expect(statuses('four, a', 'without a row, b')).toMatchObject({ matched: 3, removed: 1 });
    const { pairs, summary } = pairReports(reports['four, a']!, reports['with another request, b']!, models);
    expect(summary.cases).toMatchObject({ matched: 3, changed: 1 });
    const { name, reasons } = pairs.find(({ status }) => status === 'changed')!;
    expect([name, reasons.map(({ field }) => field)]).toEqual([
      'finds a room for r0',
      expect.arrayContaining(['fixture']),
    ]);
  });

  test('the page says so, and the help names the section', { timeout: 60_000 }, async () => {
    const page = async (after: string, ...flags: string[]) => {
      const { code, stderr } = await cli(['report', fileOf('four, a'), fileOf(after), ...flags, '--out', 'page.html']);
      expect(code, stderr).toBe(0);
      return readFileSync(inSandbox('page.html'), 'utf8').replace(/<[^>]*>/g, ' ');
    };
    expect(await page('without a row, b', '--experiment', 'requestedModel')).toContain('Not in the later report');
    expect(await page('with another request, b', '--experiment', 'requestedModel')).toMatch(/fixture\s+changed/);
    expect(await page('four, b')).toMatch(/requestedModel\s+changed/);
    const [, anchor] = commandHelp(reportCommand).match(/guide\/ci#([\w-]+)/)!;
    const headings = Array.from(guide('ci').matchAll(/^#+ (.+)$/gm), (match) =>
      match[1]!.toLowerCase().replace(/[^\w]+/g, '-'),
    );
    expect(headings).toContain(anchor);
  });

  test('old reports and baselines do not fit the new IDs', { timeout: 60_000 }, async () => {
    const env = { AGENT_MODEL: 'a', REQUESTS: JSON.stringify(rows(3)) };
    const project = (version: string) => ['--root', version, '--circuit-config', `${version}/circuit.config.ts`];
    const failed = JSON.parse(readFileSync(inSandbox(fileOf('before, a')), 'utf8'));
    failed.cases[0].verdict = 'fail';
    writeFileSync(inSandbox('failed.json'), JSON.stringify(failed));
    const rerun = await cli(['test', ...project('after'), '--rerun', 'failed.json'], env);
    expect(rerun.code, rerun.stderr).toBe(2);
    await cli(['test', ...project('before'), '--save-baseline', 'main'], env);
    const compared = await cli(['test', ...project('after'), '--compare', 'main'], env);
    expect(compared.code, compared.stderr).toBe(0);
    expect(compared.stdout.match(/: missing$/gm)).toHaveLength(4);
    expect(compared.stdout.match(/: added$/gm)).toHaveLength(4);
  });
});
