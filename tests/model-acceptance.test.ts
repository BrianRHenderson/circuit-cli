// Runs examples/model-acceptance as its users do: a process that starts the CLI once for each model, against
// a local stand-in for the model server. Most faults are then put into copies of the reports it wrote.
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

const example = resolve(import.meta.dirname, '../examples/model-acceptance');
const [gemma, qwen] = ['gemma3:12b', 'qwen3.5:4b'];
const files = { [gemma]: 'gemma3-12b.json', [qwen]: 'qwen3.5-4b.json' };
const secret = 'marker-5f1c';

let sandbox: CliSandbox, folder: string, revision: string, server: Server, url: string, accepted: string;
let first: Outcome;
let copies = 0;

interface Outcome {
  status: number;
  stdout: string;
  stderr: string;
}
/** Runs the example with the flag that older Node versions need for TypeScript. */
function accept(args: string[], env: Record<string, string> = {}): Promise<Outcome> {
  const flags = process.features.typescript ? [] : ['--experimental-strip-types'];
  return new Promise((done) =>
    execFile(
      process.execPath,
      ['--no-warnings', ...flags, join(folder, 'accept.ts'), ...args],
      { cwd: sandbox.dir, encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, FORCE_COLOR: '0', ...env } },
      (error, stdout, stderr) => done({ status: error ? Number(error.code ?? -1) : 0, stdout, stderr }),
    ),
  );
}
/** A complete live run against the stand-in. `behaviour` is the start of the URL's path. */
async function runLive(behaviour: string) {
  const dir = join(sandbox.dir, '.circuit', behaviour);
  const outcome = await accept(['--live', '--revision', revision, '--out', dir], { OLLAMA_URL: `${url}/${behaviour}` });
  return { dir, outcome };
}
/** Any, so a test can change one field. */
const read = (dir: string, file: string): any => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const write = (dir: string, file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));

/** The stand-in takes the first room that it is offered, which is right unless the request needs reading. */
function startServer() {
  const asked = new Map<string, number>();
  return createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', () => {
      const behaviour = request.url!.split('/')[1]!;
      const { model, messages } = JSON.parse(text);
      const { request: wish, options } = JSON.parse(messages.at(-1).content);
      const count = asked.set(behaviour + model, (asked.get(behaviour + model) ?? 0) + 1).get(behaviour + model)!;
      if (behaviour === 'busy-once' && model === qwen && count === 1) return void response.writeHead(503).end(secret);
      const names = options.map((option: { name: string }) => option.name);
      let room = /slide deck/.test(wish.preference) ? 'Maple' : names[0];
      if (behaviour === 'gemma-wrong' && model === gemma && names.includes('Fern')) room = names.at(-1);
      const content = JSON.stringify({ room });
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          model,
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 9, completion_tokens: 3 },
        }),
      );
    });
  });
}

beforeAll(async () => {
  sandbox = createCliSandbox('circuit-acceptance-');
  folder = join(sandbox.dir, 'examples', 'model-acceptance');
  cpSync(example, folder, { recursive: true, filter: (path) => basename(path) !== '.circuit' });
  writeFileSync(join(sandbox.dir, '.gitignore'), 'node_modules\ndist\n.circuit\n');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: sandbox.dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  revision = git('rev-parse', 'HEAD');
  server = startServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = await runLive('good');
  accepted = run.dir;
  first = run.outcome;
}, 120_000);
afterAll(() => {
  server?.close();
  sandbox?.remove();
});

describe('a complete live run', () => {
  test('is accepted, and the reports have every trial that it counted', () => {
    expect(first.stderr).toBe('');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('ACCEPTED');
    const result = read(accepted, 'acceptance.json');
    expect(result).toMatchObject({
      verdict: 'accepted',
      revision,
      reasons: [],
      counts: {
        comparableScenarios: { expected: 10, observed: 10 },
        combinations: { expected: 20, observed: 20 },
        trials: { expected: 60, observed: 60 },
        offlineOutcomes: 30,
      },
      models: [gemma, qwen].map((model) => ({
        model,
        reportedAs: [model],
        report: files[model],
        processStatus: 0,
        reportStatus: 0,
        scenarios: 10,
        trials: 30,
        retries: 0,
      })),
    });
    // Counted again from the files, without the example's own code or Circuit's reader.
    const live = [gemma, qwen].map((model) => {
      const { cases } = read(accepted, files[model]!);
      const modeOf = (saved: any) => saved.report.trials[0].attempts[0].records[0].mode;
      const required = cases.filter((saved: any) => modeOf(saved) === 'live');
      const trials = required.flatMap((saved: any) => saved.report.trials);
      const offline = cases.filter((saved: any) => modeOf(saved) === 'mock');
      expect(trials.filter((trial: any) => trial.attempts.at(-1).verdict === 'pass')).toHaveLength(30);
      expect(offline.flatMap((saved: any) => saved.report.trials)).toHaveLength(15);
      return required.map((saved: any) => saved.id).sort();
    });
    expect(new Set(live[0]).size).toBe(10);
    expect(live[0]).toEqual(live[1]);
  });

  test.concurrent('keeps a retried trial as one outcome', { timeout: 60_000 }, async () => {
    const { dir, outcome } = await runLive('busy-once');
    expect(outcome.status).toBe(0);
    const { counts, models } = read(dir, 'acceptance.json');
    expect(counts.trials).toEqual({ expected: 60, observed: 60 });
    expect(models.map((model: any) => [model.trials, model.retries])).toEqual([
      [30, 0],
      [30, 1],
    ]);
  });

  test.concurrent('keeps the failure of the first model when the second one passes', { timeout: 60_000 }, async () => {
    const { dir, outcome } = await runLive('gemma-wrong');
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toContain('FAILED');
    const { verdict, models, reasons, counts } = read(dir, 'acceptance.json');
    expect(verdict).toBe('failed');
    expect(models.map((model: any) => [model.processStatus, model.trials])).toEqual([
      [1, expect.any(Number)],
      [0, 30],
    ]);
    expect(reasons).toContainEqual(expect.objectContaining({ code: 'process-status', model: gemma, observed: 1 }));
    expect(reasons).toContainEqual(
      expect.objectContaining({
        kind: 'failed',
        code: 'trial-verdict',
        model: gemma,
        case: 'video-whiteboard',
        trial: 2,
      }),
    );
    expect(reasons.filter((reason: any) => reason.model === qwen)).toEqual([]);
    // Both sides ran, so the pair can still be compared.
    expect(counts.comparableScenarios.observed).toBe(10);
  });
});

test('refuses to start without a live opt-in, a full revision or a new folder', async () => {
  const [offline, short, reused] = await Promise.all([
    accept(['--revision', revision]),
    accept(['--live', '--revision', revision.slice(0, 7)]),
    accept(['--live', '--revision', revision, '--out', accepted]),
  ]);
  expect([offline.status, short.status, reused.status]).toEqual([2, 2, 2]);
  expect(offline.stderr).toContain('--live');
  expect(short.stderr).toContain('--revision');
  expect(reused.stderr).toContain('already exists');
});

interface Saved {
  dir: string;
  /** Any, so a fault can change one field. */
  gemma: any;
  qwen: any;
  runs: any;
}
interface Expected {
  code: string;
  model?: string;
  case?: string;
  trial?: number;
  [field: string]: unknown;
}
/** Checks a copy of the accepted run after `change`. Returns the exit code and the result. */
async function checkWith(change: (saved: Saved) => void, env?: Record<string, string>, expectedRevision = revision) {
  const dir = join(sandbox.dir, '.circuit', 'copy-' + copies++);
  mkdirSync(dir);
  for (const file of [...Object.values(files), 'runs.json']) cpSync(join(accepted, file), join(dir, file));
  const saved = { dir, gemma: read(dir, files[gemma]!), qwen: read(dir, files[qwen]!), runs: read(dir, 'runs.json') };
  // A change can also replace or delete the files themselves. Those are left alone.
  const before = JSON.stringify([saved.gemma, saved.qwen, saved.runs]);
  change(saved);
  if (JSON.stringify([saved.gemma, saved.qwen, saved.runs]) !== before) {
    write(dir, files[gemma]!, saved.gemma);
    write(dir, files[qwen]!, saved.qwen);
    write(dir, 'runs.json', saved.runs);
  }
  const outcome = await accept(['--check', dir, '--revision', expectedRevision, '--json'], env);
  return { ...outcome, result: outcome.stdout ? JSON.parse(outcome.stdout) : undefined };
}

const isLive = (saved: any) => saved.report.trials[0].attempts[0].records[0].mode === 'live';
/** The live case with this title. The tests don't use the example's own list to find it. */
const live = (report: any, title: string) => {
  const found = report.cases.find((saved: any) => saved.name === title);
  if (!found || !isLive(found)) throw Error('No live case ' + title);
  return found;
};
const drop = (report: any, title: string) => report.cases.splice(report.cases.indexOf(live(report, title)), 1);
const records = (saved: any): any[] =>
  saved.report.trials.flatMap((trial: any) => trial.attempts.flatMap((attempt: any) => attempt.records));
const allRecords = (report: any): any[] => report.cases.filter(isLive).flatMap(records);
const lastAttempt = (saved: any, trial: number) => saved.report.trials[trial - 1].attempts.at(-1);
function setVerdict(saved: any, trial: number, verdict: string) {
  saved.report.minPassRate = 0.6;
  saved.report.trials[trial - 1].verdict = verdict;
  Object.assign(lastAttempt(saved, trial), { verdict, error: secret });
}
/** Gives a case another ID everywhere, as a renamed test has. */
function rename(saved: any, id: string) {
  saved.id = saved.report.testId = id;
  for (const record of records(saved)) record.testId = id;
}
/** The agent caught the failed call and answered without the model. */
function failLastCall(record: any) {
  const event = record.events.findLast((item: any) => item.type === 'model.responded');
  delete event.result;
  delete event.usage;
  Object.assign(event, { type: 'model.failed', error: { name: 'Error', message: secret } });
  const { durationMs, modelCalls, toolCalls } = record.metrics;
  record.metrics = { durationMs, modelCalls, toolCalls, tokens: null, cost: null };
  record.coverage.usage = 'unavailable';
}

/** The agent threw, and the test caught the error. */
function failRun(record: any) {
  const error = { name: 'Error', message: secret };
  const end = record.events.at(-1);
  delete end.result;
  delete record.output;
  Object.assign(end, { type: 'agent.failed', error });
  Object.assign(record, { status: 'failed', error, outputAvailable: false });
  record.coverage.output = 'unavailable';
}

const quiet = 'Quiet video at 10:00';
const workshop = 'Projector workshop';
const faults: [name: string, change: (saved: Saved) => void, expected: Expected[]][] = [
  [
    'a scenario that one model lacks',
    ({ qwen }) => drop(qwen, workshop),
    [
      { code: 'missing-case', model: qwen, case: 'projector-workshop' },
      { code: 'pair', case: 'projector-workshop', observed: 'removed' },
    ],
  ],
  [
    'a scenario that both models lack',
    ({ gemma, qwen }) => [gemma, qwen].forEach((report) => drop(report, workshop)),
    [
      { code: 'missing-case', model: gemma, case: 'projector-workshop' },
      { code: 'missing-case', model: qwen, case: 'projector-workshop' },
    ],
  ],
  [
    'a duplicate case',
    ({ gemma }) => gemma.cases.push(live(gemma, quiet)),
    [{ code: 'duplicate-case', model: gemma, case: 'quiet-video-busy', expected: 1, observed: 2 }],
  ],
  [
    'a duplicate in place of another case',
    ({ gemma }) => {
      drop(gemma, workshop);
      gemma.cases.push(live(gemma, quiet));
    },
    [
      { code: 'duplicate-case', model: gemma, case: 'quiet-video-busy' },
      { code: 'missing-case', model: gemma, case: 'projector-workshop' },
    ],
  ],
  [
    'another live case in place of a declared one',
    ({ qwen }) => rename(live(qwen, workshop), 'other'),
    [
      { code: 'unexpected-case', model: qwen, id: 'other' },
      { code: 'missing-case', model: qwen, case: 'projector-workshop' },
    ],
  ],
  [
    'an ID that can change between runs',
    ({ qwen }) => (live(qwen, workshop).idSource = 'vitest'),
    [{ code: 'fallback-id', model: qwen, case: 'projector-workshop' }],
  ],
  [
    'another title',
    ({ qwen }) => (live(qwen, workshop).name = 'Another workshop'),
    [{ code: 'title', model: qwen, case: 'projector-workshop' }],
  ],
  [
    'a missing trial',
    ({ gemma }) => live(gemma, quiet).report.trials.pop(),
    [{ code: 'missing-trial', model: gemma, case: 'quiet-video-busy', trial: 3 }],
  ],
  [
    'a retry in place of a missing trial',
    ({ gemma }) => {
      const { trials } = live(gemma, quiet).report;
      trials.pop();
      trials[1].attempts.unshift({ ...trials[1].attempts[0], verdict: 'error', records: [], findings: [] });
    },
    [{ code: 'missing-trial', model: gemma, case: 'quiet-video-busy', trial: 3 }],
  ],
  [
    'a repeated trial',
    ({ gemma }) => {
      const { trials } = live(gemma, quiet).report;
      trials[2] = trials[1];
    },
    [{ code: 'report-unreadable', model: gemma, message: expect.stringContaining('repeats trial 2') }],
  ],
  [
    'another number of planned trials',
    ({ gemma }) => {
      const { report } = live(gemma, quiet);
      report.planned = 2;
      report.trials.pop();
    },
    [
      { code: 'planned-trials', model: gemma, case: 'quiet-video-busy', expected: 3, observed: 2 },
      { code: 'missing-trial', model: gemma, case: 'quiet-video-busy', trial: 3 },
    ],
  ],
  [
    "the first model's report for both",
    ({ dir }) => cpSync(join(dir, files[gemma]!), join(dir, files[qwen]!)),
    [{ code: 'report-stale', model: qwen, report: files[qwen] }],
  ],
  [
    'the first model asked twice',
    ({ qwen }) => allRecords(qwen).forEach((record) => (record.provenance.requestedModel = gemma)),
    [{ code: 'requested-model', model: qwen, case: 'quiet-video-busy', trial: 1, expected: qwen, observed: gemma }],
  ],
  [
    'no requested model',
    ({ qwen }) => allRecords(qwen).forEach((record) => (record.provenance.requestedModel = null)),
    [{ code: 'requested-model', model: qwen, case: 'quiet-video-busy', trial: 1, expected: qwen, observed: null }],
  ],
  [
    'an answer from another model than the one asked for',
    ({ qwen }) => {
      const [record] = lastAttempt(live(qwen, workshop), 2).records;
      record.events.find((event: any) => event.type === 'model.responded').usage.model = gemma;
    },
    [{ code: 'reported-model', model: qwen, case: 'projector-workshop', trial: 2, expected: qwen, observed: gemma }],
  ],
  [
    'another fixture for one model',
    ({ gemma }) => (live(gemma, workshop).report.fixtureHash = 'other'),
    [
      { code: 'fixture', model: gemma, case: 'projector-workshop', observed: 'other' },
      { code: 'pair', case: 'projector-workshop', observed: 'changed' },
    ],
  ],
  [
    'the same wrong fixture for both models',
    ({ gemma, qwen }) => [gemma, qwen].forEach((report) => (live(report, workshop).report.fixtureHash = 'other')),
    [
      { code: 'fixture', model: gemma, case: 'projector-workshop' },
      { code: 'fixture', model: qwen, case: 'projector-workshop' },
    ],
  ],
  [
    'other tools for one model',
    ({ gemma }) =>
      records(live(gemma, workshop)).forEach((record) => (record.provenance.toolDefinitions = { rooms: {} })),
    [{ code: 'pair', case: 'projector-workshop', message: expect.stringContaining('toolDefinitions changed') }],
  ],
  [
    'tools that neither report has',
    ({ gemma, qwen }) =>
      [gemma, qwen].forEach((report) =>
        records(live(report, workshop)).forEach((record) => (record.provenance.toolDefinitions = null)),
      ),
    [{ code: 'pair', case: 'projector-workshop', message: expect.stringContaining('toolDefinitions unknown') }],
  ],
  [
    'other settings for one model',
    ({ gemma }) => (live(gemma, workshop).report.configHash = 'other'),
    [{ code: 'pair', case: 'projector-workshop', message: expect.stringContaining('config changed') }],
  ],
  [
    'another version of Circuit for one model',
    ({ gemma }) => records(live(gemma, workshop)).forEach((record) => (record.provenance.framework = '0.1.0')),
    [{ code: 'pair', case: 'projector-workshop', message: expect.stringContaining('framework changed') }],
  ],
  [
    'changed files',
    ({ gemma }) => allRecords(gemma).forEach((record) => (record.provenance.gitDirty = true)),
    [{ code: 'revision', model: gemma, case: 'quiet-video-busy', trial: 1 }],
  ],
  [
    'files that may have changed',
    ({ gemma }) => allRecords(gemma).forEach((record) => delete record.provenance.gitDirty),
    [{ code: 'revision', model: gemma, case: 'quiet-video-busy', trial: 1 }],
  ],
  [
    'a mock in place of a live trial',
    ({ qwen }) => {
      for (const record of lastAttempt(live(qwen, workshop), 2).records)
        record.mode = record.provenance.source = 'mock';
    },
    [{ code: 'mode', model: qwen, case: 'projector-workshop', trial: 2, expected: 'live', observed: 'mock' }],
  ],
  [
    'a trial without evidence',
    ({ qwen }) => (lastAttempt(live(qwen, workshop), 2).records = []),
    [{ code: 'missing-evidence', model: qwen, case: 'projector-workshop', trial: 2 }],
  ],
  [
    'the evidence of another test',
    ({ qwen }) => lastAttempt(live(qwen, workshop), 2).records.forEach((record: any) => (record.testId = 'other')),
    [{ code: 'missing-evidence', model: qwen, case: 'projector-workshop', trial: 2 }],
  ],
  [
    'an agent that failed in a trial that passed',
    ({ qwen }) => failRun(lastAttempt(live(qwen, workshop), 2).records[0]),
    [{ code: 'execution-status', model: qwen, case: 'projector-workshop', trial: 2, observed: 'failed' }],
  ],
  [
    'an undeclared case that shows no mode',
    ({ qwen }) => {
      const control = qwen.cases.find((saved: any) => !isLive(saved));
      control.report.trials[0].attempts[0].records = [];
    },
    [{ code: 'unexpected-case', model: qwen, observed: null }],
  ],
  [
    'an answer without the model',
    ({ qwen }) => failLastCall(lastAttempt(live(qwen, workshop), 2).records[0]),
    [{ code: 'unanswered', model: qwen, case: 'projector-workshop', trial: 2 }],
  ],
  [
    'an answer without the model after an earlier reply',
    ({ qwen }) => failLastCall(lastAttempt(live(qwen, quiet), 2).records[0]),
    [{ code: 'unanswered', model: qwen, case: 'quiet-video-busy', trial: 2 }],
  ],
  [
    'a skipped scenario',
    ({ gemma }) => {
      const saved = live(gemma, workshop);
      Object.assign(saved, { id: 'vitest-1', idSource: 'vitest', verdict: 'skip', report: undefined });
    },
    [
      { code: 'missing-case', model: gemma, case: 'projector-workshop' },
      { code: 'fallback-id', model: gemma, id: 'vitest-1' },
    ],
  ],
  [
    'an error in a trial',
    ({ gemma }) => setVerdict(live(gemma, workshop), 2, 'error'),
    [
      {
        kind: 'incomplete',
        code: 'trial-verdict',
        model: gemma,
        case: 'projector-workshop',
        trial: 2,
        observed: 'error',
      },
    ],
  ],
  [
    'an inconclusive trial',
    ({ gemma }) => setVerdict(live(gemma, workshop), 2, 'inconclusive'),
    [{ kind: 'incomplete', code: 'trial-verdict', model: gemma, trial: 2, observed: 'inconclusive' }],
  ],
  [
    'a verdict that the trials contradict',
    ({ gemma }) => (live(gemma, workshop).verdict = 'fail'),
    [
      { code: 'inconsistent-verdict', model: gemma },
      { code: 'case-verdict', model: gemma, case: 'projector-workshop', observed: 'fail' },
    ],
  ],
  [
    'a failed control in a report that says it passed',
    ({ gemma }) => {
      const control = gemma.cases.find((saved: any) => !isLive(saved));
      Object.assign(control, { verdict: 'fail', message: 'A hook failed' });
    },
    [{ code: 'inconsistent-verdict', model: gemma }],
  ],
  [
    'an error outside the tests',
    ({ gemma }) => gemma.errors.push(secret),
    [{ code: 'run-errors', model: gemma, expected: 0, observed: 1 }],
  ],
  [
    'a report that disagrees with its process',
    ({ gemma }) => (gemma.exitCode = 2),
    [
      { code: 'report-status', model: gemma, expected: 0, observed: 2 },
      { code: 'status-mismatch', model: gemma },
    ],
  ],
  [
    'a process that was stopped',
    ({ runs }) => Object.assign(runs[0], { status: null, signal: 'SIGTERM' }),
    [{ code: 'process-status', model: gemma, observed: 'SIGTERM' }],
  ],
  [
    'a passing run after a failed one',
    ({ runs }) => runs.unshift({ ...runs[0], status: 1 }),
    [
      { code: 'process-repeated', model: gemma, expected: 1, observed: 2 },
      { code: 'process-status', model: gemma, observed: 1 },
    ],
  ],
  ['a run without process evidence', ({ runs }) => runs.pop(), [{ code: 'process-missing', model: qwen }]],
  [
    'no process evidence',
    ({ dir }) => rmSync(join(dir, 'runs.json')),
    [
      { code: 'process-missing', model: gemma },
      { code: 'process-missing', model: qwen },
    ],
  ],
  [
    'a report from before the run',
    ({ gemma }) => (gemma.startedAt = '2026-01-01T00:00:00.000Z'),
    [{ code: 'report-stale', model: gemma, report: files[gemma] }],
  ],
  [
    'a report without a start time',
    ({ gemma }) => delete gemma.startedAt,
    [{ code: 'report-stale', model: gemma, observed: null }],
  ],
  [
    'no report',
    ({ dir }) => rmSync(join(dir, files[qwen]!)),
    [{ code: 'report-missing', model: qwen, report: files[qwen] }],
  ],
  [
    'a damaged report',
    ({ dir }) => writeFileSync(join(dir, files[qwen]!), `{"version":2,"errors":[${secret}`),
    [{ code: 'report-unreadable', model: qwen, report: files[qwen] }],
  ],
];

describe('one fault in an accepted run', () => {
  test.concurrent.each(faults)('%s is named', { timeout: 60_000 }, async (_, change, expected) => {
    const { status, stdout, result } = await checkWith(change);
    for (const reason of expected) expect(result.reasons).toContainEqual(expect.objectContaining(reason));
    const failed = result.reasons.some((reason: any) => reason.kind === 'failed');
    expect(result.verdict).toBe(failed ? 'failed' : 'incomplete');
    expect(status).toBe(failed ? 1 : 3);
    // Neither an agent's error nor a piece of a damaged file.
    expect(stdout).not.toContain(secret);
  });

  test('a failed trial counts, also when enough others passed', { timeout: 60_000 }, async () => {
    const { status, stdout, result } = await checkWith(({ gemma }) => setVerdict(live(gemma, workshop), 2, 'fail'));
    expect(status).toBe(1);
    // The case, the report and the process all say pass.
    expect(result.reasons).toEqual([
      expect.objectContaining({
        kind: 'failed',
        code: 'trial-verdict',
        model: gemma,
        case: 'projector-workshop',
        trial: 2,
        expected: 'pass',
        observed: 'fail',
      }),
    ]);
    expect(result.counts).toMatchObject({ combinations: { observed: 19 }, trials: { observed: 59 } });
    expect(stdout).not.toContain(secret);
  });

  test('a scenario that both models mocked is no live pair', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma, qwen }) => {
      for (const report of [gemma, qwen])
        for (const record of records(live(report, workshop))) record.mode = record.provenance.source = 'mock';
    });
    expect(status).toBe(3);
    // They match each other, so only their mode tells.
    expect(result.reasons.map((reason: any) => reason.code)).toEqual(Array(6).fill('mode'));
    expect(result.counts).toMatchObject({
      comparableScenarios: { observed: 9 },
      combinations: { observed: 18 },
      trials: { observed: 54 },
    });
  });

  test('eight offline pairs are no evidence', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith((saved) => {
      for (const side of ['gemma', 'qwen'] as const) {
        const { cases } = saved[side];
        const kept = cases.filter(isLive).slice(0, 4);
        kept.forEach((item: any, index: number) => rename(item, `${side}-${index}`));
        saved[side].cases = [...cases.filter((item: any) => !isLive(item)).slice(0, 8), ...kept];
      }
    });
    expect(status).toBe(3);
    expect(result.counts).toMatchObject({
      comparableScenarios: { expected: 10, observed: 0 },
      combinations: { expected: 20, observed: 0 },
      trials: { expected: 60, observed: 0 },
    });
    const codes = result.reasons.map((reason: any) => reason.code);
    expect(codes.filter((code: string) => code === 'missing-case')).toHaveLength(20);
    expect(codes.filter((code: string) => code === 'unexpected-case')).toHaveLength(8);
  });
});

test('says when the provider reported no model, and still accepts', { timeout: 60_000 }, async () => {
  const { status, result } = await checkWith(({ qwen }) => {
    for (const record of allRecords(qwen)) for (const event of record.events) delete event.usage?.model;
  });
  expect(status).toBe(0);
  expect(result.models.map((model: any) => model.reportedAs)).toEqual([[gemma], []]);
});

test('needs the declared revision', { timeout: 60_000 }, async () => {
  const other = '0'.repeat(40);
  const { status, result } = await checkWith(() => {}, {}, other);
  expect(status).toBe(3);
  expect(result.reasons).toContainEqual(
    expect.objectContaining({ code: 'revision', model: qwen, trial: 3, expected: other, observed: revision }),
  );
  expect(existsSync(join(accepted, 'acceptance.json'))).toBe(true);
});
