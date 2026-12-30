// Runs examples/model-acceptance as its users do: a process that starts the CLI once for each model, against
// a local stand-in for the model server. Most faults are then put into copies of the reports it wrote.
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

const example = resolve(import.meta.dirname, '../examples/model-acceptance');
const [gemma, qwen] = ['gemma3:12b', 'qwen3.5:4b'];
const files = { [gemma]: 'gemma3-12b.json', [qwen]: 'qwen3.5-4b.json' };
const secret = 'marker-5f1c';

let sandbox: CliSandbox, project: Project, server: Server, url: string, accepted: string, failing: string;
let first: Outcome;
let copies = 0;

interface Outcome {
  status: number;
  stdout: string;
  stderr: string;
}
/** A copy of the example, committed in a repository of its own. */
interface Project {
  folder: string;
  revision: string;
}
/** Runs the example with the flag that older Node versions need for TypeScript. */
function accept(args: string[], { folder } = project, env: Record<string, string> = {}): Promise<Outcome> {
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
const liveRuns = new Map<string, Promise<{ dir: string; outcome: Outcome }>>();
/** A complete live run against the stand-in, once for each project. `behaviour` is the start of the URL's path. */
function runLive(behaviour: string, used = project) {
  const dir = join(used.folder, '.circuit', behaviour);
  const started = liveRuns.get(dir);
  if (started) return started;
  const run = accept(['--live', '--revision', used.revision, '--out', dir], used, {
    OLLAMA_URL: `${url}/${behaviour}`,
  }).then((outcome) => ({ dir, outcome }));
  liveRuns.set(dir, run);
  return run;
}
/** What the example said, for a test to compare with values of its own. */
function summary({ dir, outcome }: { dir: string; outcome: Outcome }) {
  const { verdict, models, reasons, counts } = read(dir, 'acceptance.json');
  const of = (model: string) => reasons.filter((reason: any) => reason.model === model);
  return { status: outcome.status, verdict, models, reasons, counts, gemma: of(gemma), qwen: of(qwen) };
}
/** Any, so a test can change one field. */
const read = (dir: string, file: string): any => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const write = (dir: string, file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));

interface Request {
  model: string;
  preference: string;
  names: string[];
  /** How often this model got this request. */
  count: number;
}
interface Answer {
  /** Another HTTP status than 200. The body is then no completion. */
  status?: number;
  content?: string;
  /** Left out of the reply when undefined, and `stop` when the answer doesn't have it. */
  finish?: string | null;
}
const choose = (room: string) => JSON.stringify({ room });
const wrongRoom = ({ names }: Request) => ({ content: choose(names.at(-1)!) });
const forGemma = (preference: string, answer: (request: Request) => Answer) => (request: Request) =>
  request.model === gemma && request.preference === preference ? answer(request) : {};
const fernRequest = 'Video and a whiteboard';
const interruptions: Record<string, Answer> = {
  [fernRequest]: { finish: 'length', content: '{"room":"Fe' },
  'A whiteboard': { finish: 'content_filter' },
  'A workshop with a projector': { finish: undefined },
  'A hushed place for a Zoom interview': { finish: null },
  'Sketch on a dry-erase board': { finish: 'paused' },
};
/** What differs from a good answer. */
const behaviours = new Map<string, (request: Request) => Answer>(
  Object.entries({
    good: () => ({}),
    'busy-once': ({ model, preference, count }: Request) =>
      model === qwen && preference === fernRequest && count === 1 ? { status: 503 } : {},
    'gemma-wrong': forGemma(fernRequest, wrongRoom),
    'gemma-wrong-once': forGemma(fernRequest, (request) => (request.count === 2 ? wrongRoom(request) : {})),
    'gemma-invents': forGemma(fernRequest, () => ({ content: choose('Attic') })),
    'gemma-garbage': forGemma(fernRequest, () => ({ content: 'The Fern room, ' + secret })),
    'gemma-asks-tool': forGemma(fernRequest, () => ({ finish: 'tool_calls' })),
    'gemma-length': forGemma(fernRequest, () => ({ finish: 'length' })),
    'gemma-interrupted': ({ model, preference }: Request) => (model === gemma ? (interruptions[preference] ?? {}) : {}),
    'gemma-refused': ({ model }: Request) => (model === gemma ? { status: 400 } : {}),
    'gemma-wrong-qwen-refused': (request: Request) =>
      request.model === qwen ? { status: 400 } : forGemma(fernRequest, wrongRoom)(request),
  }),
);

/** The stand-in takes the first room that it is offered, which is right unless the request needs reading. */
function startServer() {
  const asked = new Map<string, number>();
  return createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', () => {
      const behaviour = request.url!.split('/')[1]!;
      // Compared, not looked up: CodeQL takes a function found by a name from the URL for the caller's choice.
      const answer = [...behaviours].find(([name]) => name === behaviour)?.[1];
      if (!answer) throw Error(`The stand-in has no behaviour ${behaviour}`);
      const { model, messages } = JSON.parse(text);
      const { request: wish, options } = JSON.parse(messages.at(-1).content);
      const { preference } = wish;
      const key = [behaviour, model, preference].join();
      const count = (asked.get(key) ?? 0) + 1;
      asked.set(key, count);
      const names: string[] = options.map((option: { name: string }) => option.name);
      const good = { finish: 'stop', content: choose(/slide deck/.test(preference) ? 'Maple' : names[0]!) };
      const { status, content, finish } = { ...good, ...answer({ model, preference, names, count }) };
      if (status) return void response.writeHead(status).end(secret);
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          model,
          choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 9, completion_tokens: 3 },
        }),
      );
    });
  });
}

/** Commits a copy of the example. `edit` can change its files first. */
function createProject(name: string, edit: (folder: string) => void = () => {}): Project {
  const root = join(sandbox.dir, name);
  const folder = join(root, 'examples', 'model-acceptance');
  cpSync(example, folder, {
    recursive: true,
    filter: (path) => !['.circuit', 'node_modules'].includes(basename(path)),
  });
  writeFileSync(join(root, '.gitignore'), 'node_modules\n.circuit\n');
  edit(folder);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  return { folder, revision: git('rev-parse', 'HEAD') };
}
/** Replaces the one place where `file` has `before`. */
function replaceIn(file: string, before: string, after: string) {
  const parts = readFileSync(file, 'utf8').split(before);
  if (parts.length !== 2) throw Error(`${file} has ${parts.length - 1} places with ${before}`);
  writeFileSync(file, parts.join(after));
}

beforeAll(async () => {
  sandbox = createCliSandbox('circuit-acceptance-');
  project = createProject('main');
  server = startServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const [good, wrong] = await Promise.all([runLive('good'), runLive('gemma-wrong')]);
  accepted = good.dir;
  first = good.outcome;
  failing = wrong.dir;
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
      revision: project.revision,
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

  test('keeps the failure of the first model when the second one passes', () => {
    const { verdict, models, reasons, counts } = read(failing, 'acceptance.json');
    expect(verdict).toBe('failed');
    expect(models.map((model: any) => [model.processStatus, model.reportStatus, model.trials])).toEqual([
      [1, 1, 27],
      [0, 0, 30],
    ]);
    // The exit codes and the case follow from the trials, so nothing here is incomplete.
    const about = { kind: 'failed', model: gemma };
    const trial = { ...about, code: 'trial-verdict', case: 'video-whiteboard', expected: 'pass', observed: 'fail' };
    expect(reasons).toHaveLength(6);
    for (const reason of [
      { ...about, code: 'process-status', observed: 1 },
      { ...about, code: 'report-status', observed: 1 },
      { ...about, code: 'case-verdict', case: 'video-whiteboard', observed: 'fail' },
      ...[1, 2, 3].map((number) => ({ ...trial, trial: number })),
    ])
      expect(reasons).toContainEqual(expect.objectContaining(reason));
    // Both sides ran, so the pair can still be compared.
    expect(counts.comparableScenarios.observed).toBe(10);
  });

  test.concurrent('refuses a right answer that was cut off', { timeout: 60_000 }, async () => {
    const { status, verdict, gemma: found, qwen: others, models, counts } = summary(await runLive('gemma-length'));
    expect([status, verdict]).toEqual([3, 'incomplete']);
    // Circuit's own verdict on an interruption: an error, which exits with 2 and isn't tried again.
    expect(models[0]).toMatchObject({ processStatus: 2, reportStatus: 2, trials: 27, retries: 0 });
    for (const trial of [1, 2, 3]) {
      const about = { kind: 'incomplete', case: 'video-whiteboard', trial };
      expect(found).toContainEqual(expect.objectContaining({ ...about, code: 'trial-verdict', observed: 'error' }));
      expect(found).toContainEqual(expect.objectContaining({ ...about, code: 'interrupted' }));
    }
    // The success of the second model stands, and clears nothing.
    expect(others).toEqual([]);
    expect(models[1]).toMatchObject({ processStatus: 0, scenarios: 10, trials: 30 });
    expect(counts.trials).toEqual({ expected: 60, observed: 57 });
  });

  test.concurrent('counts only answers that say they are complete', { timeout: 60_000 }, async () => {
    const { status, verdict, gemma: found, models } = summary(await runLive('gemma-interrupted'));
    expect([status, verdict]).toEqual([3, 'incomplete']);
    const interrupted = found.filter((reason: any) => reason.code === 'interrupted');
    // Cut off, filtered, without a reason, with an empty one and with an unknown one.
    expect([...new Set(interrupted.map((reason: any) => reason.case))].sort()).toEqual([
      'dry-erase',
      'hushed-zoom',
      'projector-workshop',
      'video-whiteboard',
      'whiteboard-five',
    ]);
    expect(interrupted).toHaveLength(15);
    expect(found.every((reason: any) => reason.kind === 'incomplete')).toBe(true);
    expect(models[0].trials).toBe(15);
  });

  test.concurrent('takes no failure from a server that refused to answer', { timeout: 60_000 }, async () => {
    const { status, verdict, gemma: found, models } = summary(await runLive('gemma-refused'));
    expect([status, verdict]).toEqual([3, 'incomplete']);
    // Circuit's exit code is that of a failed test. No model was tested.
    expect(models[0]).toMatchObject({ processStatus: 1, reportStatus: 1, trials: 0 });
    expect(found).toContainEqual(expect.objectContaining({ code: 'unanswered', case: 'slide-deck', trial: 3 }));
    expect(found.every((reason: any) => reason.kind === 'incomplete')).toBe(true);
  });

  test.concurrent('says failed when one model failed and the other gave no evidence', { timeout: 60_000 }, async () => {
    const { status, verdict, gemma: found, qwen: others } = summary(await runLive('gemma-wrong-qwen-refused'));
    expect([status, verdict]).toEqual([1, 'failed']);
    expect(found.map((reason: any) => reason.kind)).toEqual(Array(6).fill('failed'));
    expect(others).toContainEqual(expect.objectContaining({ code: 'process-status', observed: 1 }));
    expect(others.every((reason: any) => reason.kind === 'incomplete')).toBe(true);
  });

  test.concurrent.each([
    ['a room that was not offered', 'gemma-invents'],
    ['a tool that was not offered', 'gemma-asks-tool'],
  ])('is a failure of the model when it asks for %s', { timeout: 60_000 }, async (_, behaviour) => {
    const { status, verdict, gemma: found } = summary(await runLive(behaviour));
    expect([status, verdict]).toEqual([1, 'failed']);
    const about = { kind: 'failed', case: 'video-whiteboard', trial: 1 };
    expect(found).toContainEqual(expect.objectContaining({ ...about, code: 'trial-verdict', observed: 'fail' }));
    expect(found).toContainEqual(expect.objectContaining({ ...about, code: 'execution-status', observed: 'failed' }));
  });

  test.concurrent('counts one failed trial in a suite that tolerates it', { timeout: 60_000 }, async () => {
    const tolerant = createProject('tolerant', (folder) =>
      replaceIn(join(folder, 'circuit.config.ts'), 'strictScripts: true,', 'strictScripts: true, minPassRate: 0.6,'),
    );
    const { status, verdict, models, reasons, counts } = summary(await runLive('gemma-wrong-once', tolerant));
    expect([status, verdict]).toEqual([1, 'failed']);
    // The case, the report and the process all say pass.
    expect(models[0]).toMatchObject({ processStatus: 0, reportStatus: 0 });
    expect(reasons).toEqual([
      expect.objectContaining({
        kind: 'failed',
        code: 'trial-verdict',
        model: gemma,
        case: 'video-whiteboard',
        trial: 2,
        expected: 'pass',
        observed: 'fail',
      }),
    ]);
    expect(counts).toMatchObject({ combinations: { observed: 19 }, trials: { observed: 59 } });
  });

  test.concurrent('does not blame a model for a failed offline control', { timeout: 60_000 }, async () => {
    const broken = createProject('broken', (folder) =>
      replaceIn(join(folder, 'rooms.circuit.test.ts'), '{ room: null, skipped: [] }', "{ room: 'Birch', skipped: [] }"),
    );
    const { status, verdict, models, reasons, counts } = summary(await runLive('good', broken));
    expect([status, verdict]).toEqual([3, 'incomplete']);
    expect(models.map((model: any) => model.processStatus)).toEqual([1, 1]);
    expect(counts.trials).toEqual({ expected: 60, observed: 60 });
    for (const model of [gemma, qwen]) {
      const own = reasons.filter((reason: any) => reason.model === model);
      expect(own.map((reason: any) => [reason.kind, reason.code]).sort()).toEqual([
        ['incomplete', 'control-verdict'],
        ['incomplete', 'process-status'],
        ['incomplete', 'report-status'],
      ]);
    }
  });
});

test('refuses to start without a live opt-in, a full revision or a new folder', async () => {
  const [offline, short, reused] = await Promise.all([
    accept(['--revision', project.revision]),
    accept(['--live', '--revision', project.revision.slice(0, 7)]),
    accept(['--live', '--revision', project.revision, '--out', accepted]),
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
/** Checks a copy of a finished run after `change`. Returns the exit code and the result. */
async function checkWith(change: (saved: Saved) => void, base = accepted, revision = project.revision) {
  const dir = join(dirname(base), 'copy-' + copies++);
  mkdirSync(dir);
  for (const file of [...Object.values(files), 'runs.json']) cpSync(join(base, file), join(dir, file));
  const saved = { dir, gemma: read(dir, files[gemma]!), qwen: read(dir, files[qwen]!), runs: read(dir, 'runs.json') };
  // A change can also replace or delete the files themselves. Those are left alone.
  const before = JSON.stringify([saved.gemma, saved.qwen, saved.runs]);
  change(saved);
  if (JSON.stringify([saved.gemma, saved.qwen, saved.runs]) !== before) {
    write(dir, files[gemma]!, saved.gemma);
    write(dir, files[qwen]!, saved.qwen);
    write(dir, 'runs.json', saved.runs);
  }
  const outcome = await accept(['--check', dir, '--revision', revision, '--json']);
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
/** One trial ended otherwise, and the case's summary says so too. */
function setVerdict(saved: any, trial: number, verdict: string, count: string) {
  const { report } = saved;
  Object.assign(report, { minPassRate: 0.6, passed: 2, passRate: 2 / 3, [count]: 1 });
  report.trials[trial - 1].verdict = verdict;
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
    ({ gemma }) => setVerdict(live(gemma, workshop), 2, 'error', 'errors'),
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
    ({ gemma }) => setVerdict(live(gemma, workshop), 2, 'inconclusive', 'inconclusive'),
    [{ kind: 'incomplete', code: 'trial-verdict', model: gemma, trial: 2, observed: 'inconclusive' }],
  ],
  [
    'a verdict that the trials contradict',
    ({ gemma }) => (live(gemma, workshop).verdict = 'fail'),
    [
      { code: 'inconsistent-verdict', model: gemma },
      { kind: 'incomplete', code: 'case-verdict', model: gemma, case: 'projector-workshop', observed: 'fail' },
    ],
  ],
  [
    'a failed control in a report that says it passed',
    ({ gemma }) => {
      const control = gemma.cases.find((saved: any) => !isLive(saved));
      Object.assign(control, { verdict: 'fail', message: 'A hook failed' });
    },
    [
      { code: 'inconsistent-verdict', model: gemma },
      { code: 'control-verdict', model: gemma, expected: 'pass', observed: 'fail' },
    ],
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
  [
    'a pass after an attempt that failed',
    ({ gemma }) => {
      const { attempts } = live(gemma, quiet).report.trials[1];
      attempts.unshift({ ...attempts[0], verdict: 'fail', error: secret, records: [], findings: [] });
    },
    [{ code: 'earlier-attempt', model: gemma, trial: 2, expected: 'error', observed: 'fail' }],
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
    // Both models passed in the run that was changed, so no change can make one of them fail.
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons.filter((reason: any) => reason.kind !== 'incomplete')).toEqual([]);
    // Neither an agent's error nor a piece of a damaged file.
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

/** Each changes one field of a case's own summary. The trials under it still say that all three passed. */
const summaries: [field: string, value: unknown, expected: number][] = [
  ['passed', 2, 3],
  ['failed', 1, 0],
  ['errors', 1, 0],
  ['inconclusive', 1, 0],
  ['missing', 1, 0],
  ['criticalViolations', 1, 0],
  ['passRate', 0.5, 1],
  ['passed', secret, 3],
  ['failed', null, 0],
  ['errors', -1, 0],
  ['passRate', undefined, 1],
];
describe('a summary that contradicts its trials', () => {
  test.concurrent.each(summaries)('%s as %s', { timeout: 60_000 }, async (field, value, expected) => {
    const { status, stdout, result } = await checkWith(({ gemma }) => (live(gemma, quiet).report[field] = value));
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons).toEqual([
      expect.objectContaining({
        kind: 'incomplete',
        code: 'inconsistent-counts',
        model: gemma,
        report: files[gemma],
        case: 'quiet-video-busy',
        id: live(read(accepted, files[gemma]!), quiet).id,
        field,
        expected,
        observed: typeof value === 'number' ? value : null,
      }),
    ]);
    expect(stdout).not.toContain(secret);
  });

  test.concurrent('is refused also when its total is right', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ qwen }) =>
      Object.assign(live(qwen, workshop).report, { passed: 2, failed: 1 }),
    );
    expect(status).toBe(3);
    // Only the second model is affected.
    expect(result.reasons.map((reason: any) => [reason.model, reason.code, reason.field])).toEqual([
      [qwen, 'inconsistent-counts', 'passed'],
      [qwen, 'inconsistent-counts', 'failed'],
    ]);
  });

  test.concurrent('is refused for a trial that was planned and has no outcome', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma }) => (live(gemma, quiet).report.planned = 4));
    expect(status).toBe(3);
    const about = { model: gemma, case: 'quiet-video-busy' };
    for (const reason of [
      { ...about, code: 'planned-trials', expected: 3, observed: 4 },
      { ...about, code: 'inconsistent-counts', field: 'missing', expected: 1, observed: 0 },
    ])
      expect(result.reasons).toContainEqual(expect.objectContaining(reason));
  });

  test.concurrent('is refused for an offline control too', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma }) => {
      gemma.cases.find((saved: any) => !isLive(saved)).report.passed = 0;
    });
    expect(status).toBe(3);
    expect(result.reasons).toEqual([expect.objectContaining({ code: 'inconsistent-counts', field: 'passed' })]);
  });

  test.concurrent('is not one that lacks an optional field', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma, qwen }) => {
      for (const saved of [...gemma.cases, ...qwen.cases]) {
        delete saved.durationMs;
        delete saved.report.metrics;
        delete saved.report.verdict;
      }
    });
    expect([status, result.verdict]).toEqual([0, 'accepted']);
  });
});

/** Each changes runs.json only. The reports still have 60 passing trials. */
const later = ({ endedAt }: any) => ({ launchedAt: endedAt, endedAt });
const manifests: [name: string, change: (runs: any) => void, expected: Expected][] = [
  [
    'an exit code next to a signal',
    (runs) => (runs[0].signal = 'SIGTERM'),
    { code: 'process-contradiction', model: gemma, field: 'signal', expected: null, observed: 'SIGTERM' },
  ],
  ['no exit code', (runs) => delete runs[0].status, { code: 'process-malformed', model: gemma, field: 'status' }],
  [
    'an exit code that is text',
    (runs) => (runs[0].status = secret),
    { code: 'process-malformed', model: gemma, field: 'status' },
  ],
  ['no signal field', (runs) => delete runs[1].signal, { code: 'process-malformed', model: qwen, field: 'signal' }],
  [
    'a signal that is none',
    (runs) => Object.assign(runs[0], { status: null, signal: secret }),
    { code: 'process-malformed', model: gemma, field: 'signal' },
  ],
  [
    'a process that was stopped',
    (runs) => Object.assign(runs[0], { status: null, signal: 'SIGTERM' }),
    { code: 'process-status', model: gemma, expected: 0, observed: 'SIGTERM' },
  ],
  [
    'a process that never started',
    (runs) => (runs[0].status = null),
    { code: 'process-status', model: gemma, expected: 0, observed: null },
  ],
  [
    'a third model that passed',
    (runs) => runs.push({ ...runs[1], ...later(runs[1]), model: 'other:1b', report: 'other.json' }),
    { code: 'process-unexpected', model: 'other:1b', report: 'other.json' },
  ],
  [
    'a third model that failed',
    (runs) => runs.push({ ...runs[1], ...later(runs[1]), model: 'other:1b', report: 'other.json', status: 1 }),
    { code: 'process-unexpected', model: 'other:1b' },
  ],
  [
    'a repeated model',
    (runs) => runs.push({ ...runs[0], ...later(runs[1]) }),
    { code: 'process-repeated', model: gemma, expected: 1, observed: 2 },
  ],
  [
    'no launch time',
    (runs) => delete runs[0].launchedAt,
    { code: 'process-malformed', model: gemma, field: 'launchedAt' },
  ],
  [
    'an end time that is none',
    (runs) => (runs[0].endedAt = secret),
    { code: 'process-malformed', model: gemma, field: 'endedAt' },
  ],
  [
    'an end before the launch',
    (runs) => (runs[0].endedAt = '2026-01-01T00:00:00.000Z'),
    { code: 'process-times', model: gemma, observed: '2026-01-01T00:00:00.000Z' },
  ],
  [
    'two models at the same time',
    (runs) => (runs[1].launchedAt = runs[0].launchedAt),
    { code: 'process-overlap', model: qwen },
  ],
  ['no report name', (runs) => delete runs[0].report, { code: 'process-malformed', model: gemma, field: 'report' }],
  ['no model name', (runs) => delete runs[0].model, { code: 'process-malformed', field: 'model' }],
  ['a record that is none', (runs) => runs.push(null), { code: 'process-malformed', field: 'model' }],
];
describe('process evidence', () => {
  test.concurrent.each(manifests)('%s is refused', { timeout: 60_000 }, async (_, change, expected) => {
    const { status, stdout, result } = await checkWith(({ runs }) => change(runs));
    expect(result.reasons).toContainEqual(expect.objectContaining({ kind: 'incomplete', ...expected }));
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(stdout).not.toContain(secret);
  });
});

/** Every failing trial of a run in which one model really chose a wrong room. */
const failedRecords = ({ gemma }: Saved) => records(live(gemma, 'Video and whiteboard for two'));
const unusable: [name: string, change: (saved: Saved) => void, expected: Expected, revision?: string][] = [
  [
    'there is no report',
    ({ dir }) => rmSync(join(dir, files[gemma]!)),
    { code: 'report-missing', report: files[gemma] },
  ],
  [
    'the model was mocked',
    (saved) => failedRecords(saved).forEach((record) => (record.mode = record.provenance.source = 'mock')),
    { code: 'mode', trial: 2, observed: 'mock' },
  ],
  ['no reply came', (saved) => failedRecords(saved).forEach(failLastCall), { code: 'unanswered', trial: 2 }],
  [
    'another model was asked',
    (saved) => failedRecords(saved).forEach((record) => (record.provenance.requestedModel = qwen)),
    { code: 'requested-model', trial: 2, observed: qwen },
  ],
  ['another commit was tested', () => {}, { code: 'revision', trial: 2 }, '0'.repeat(40)],
  [
    'another fixture was used',
    ({ gemma }) => (live(gemma, 'Video and whiteboard for two').report.fixtureHash = 'other'),
    { code: 'fixture', observed: 'other' },
  ],
  [
    'the summary says that a trial passed',
    ({ gemma }) => (live(gemma, 'Video and whiteboard for two').report.passed = 1),
    { code: 'inconsistent-counts', field: 'passed', expected: 0, observed: 1 },
  ],
  [
    'the process record contradicts itself',
    ({ runs }) => (runs[0].signal = 'SIGTERM'),
    { code: 'process-contradiction', observed: 'SIGTERM' },
  ],
  [
    'the process record is damaged',
    ({ runs }) => (runs[0].status = '1'),
    { code: 'process-malformed', field: 'status' },
  ],
];
describe('a wrong answer', () => {
  test.concurrent.each(unusable)('proves nothing when %s', { timeout: 60_000 }, async (_, change, reason, revision) => {
    const { status, result } = await checkWith(change, failing, revision);
    expect(result.reasons).toContainEqual(expect.objectContaining({ kind: 'incomplete', model: gemma, ...reason }));
    // The process and the report still have the exit code of a failed test.
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
  });

  test.concurrent('stays a failure when the model later passed', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ dir, runs }) => {
      cpSync(join(accepted, files[gemma]!), join(dir, 'again.json'));
      runs.push({ ...read(accepted, 'runs.json')[0], report: 'again.json' });
    }, failing);
    expect([status, result.verdict]).toEqual([1, 'failed']);
    const about = { model: gemma, report: files[gemma] };
    expect(result.reasons).toContainEqual(expect.objectContaining({ ...about, code: 'process-repeated', observed: 2 }));
    expect(result.reasons).toContainEqual(expect.objectContaining({ ...about, kind: 'failed', code: 'trial-verdict' }));
  });

  test.concurrent('stays a failure when another trial has no evidence', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma }) => {
      failLastCall(lastAttempt(live(gemma, 'Video and whiteboard for two'), 1).records[0]);
    }, failing);
    expect([status, result.verdict]).toEqual([1, 'failed']);
    const verdicts = result.reasons.filter((reason: any) => reason.code === 'trial-verdict');
    expect(verdicts.map((reason: any) => [reason.trial, reason.kind])).toEqual([
      [1, 'incomplete'],
      [2, 'failed'],
      [3, 'failed'],
    ]);
  });
});

const fern = 'Video and whiteboard for two';
/** What identifies an attempt, and the executions in it. The rest of the evidence stays as it was. */
interface Identity {
  attempt?: string;
  execution?: string;
}
function identify(attempt: any, { attempt: trialId, execution }: Identity) {
  if (trialId) attempt.trialId = trialId;
  for (const record of attempt.records) {
    if (trialId) record.trialId = trialId;
    if (!execution) continue;
    record.id = execution;
    for (const event of record.events) event.runId = execution;
  }
  return attempt;
}
const identityOf = (attempt: any): Required<Identity> => ({
  attempt: attempt.trialId,
  execution: attempt.records[0].id,
});
/** A copy of an attempt that Circuit would have made separately. */
const separate = (attempt: any) =>
  identify(structuredClone(attempt), { attempt: randomUUID(), execution: randomUUID() });
/** Puts a copy of one trial in the place of another, and changes nothing but its number. */
function copyTrial(saved: any, from: number, to: number) {
  const copy = structuredClone(saved.report.trials[from - 1]);
  copy.trial = to;
  for (const attempt of copy.attempts) for (const record of attempt.records) record.trial = to;
  saved.report.trials[to - 1] = copy;
}
const about = (reasons: any[], code: string) =>
  reasons.filter((reason) => reason.code === code).map(({ model, case: name, trial }) => [model, name, trial]);

describe('evidence that stands for two trials', () => {
  test.concurrent.each([
    ['the first model', 'gemma', gemma, 28, 30],
    ['the second model', 'qwen', qwen, 30, 28],
  ] as const)('is refused when trial 3 is a copy of trial 2, for %s', { timeout: 60_000 }, async (...row) => {
    const [, side, model, ...trials] = row;
    let id = '';
    const { status, result } = await checkWith((saved) => {
      copyTrial(live(saved[side], quiet), 2, 3);
      id = lastAttempt(live(saved[side], quiet), 2).trialId;
    });
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    // Which of the two is the copy can't be told, so neither counts.
    for (const code of ['reused-attempt', 'reused-execution'])
      expect(about(result.reasons, code)).toEqual([
        [model, 'quiet-video-busy', 2],
        [model, 'quiet-video-busy', 3],
      ]);
    expect(result.reasons).toHaveLength(4);
    expect(result.reasons).toContainEqual(
      expect.objectContaining({ kind: 'incomplete', code: 'reused-attempt', trial: 3, evidence: id }),
    );
    expect(result.models.map((item: any) => item.trials)).toEqual(trials);
    expect(result.counts).toMatchObject({ combinations: { observed: 19 }, trials: { expected: 60, observed: 58 } });
  });

  test.concurrent.each([
    ['an attempt', 'attempt', 'reused-attempt'],
    ['an execution', 'execution', 'reused-execution'],
  ] as const)('is refused when only the ID of %s repeats', { timeout: 60_000 }, async (_, part, code) => {
    const { status, result } = await checkWith(({ gemma }) => {
      const saved = live(gemma, quiet);
      identify(lastAttempt(saved, 3), { [part]: identityOf(lastAttempt(saved, 1))[part] });
    });
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons.map((reason: any) => [reason.code, reason.trial])).toEqual([
      [code, 1],
      [code, 3],
    ]);
  });

  test.concurrent('is refused across scenarios and models', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith((saved) => {
      const used = identityOf(lastAttempt(live(saved.gemma, quiet), 1));
      identify(lastAttempt(live(saved.gemma, workshop), 2), used);
      identify(lastAttempt(live(saved.qwen, fern), 3), used);
    });
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(about(result.reasons, 'reused-execution')).toEqual([
      [gemma, 'quiet-video-busy', 1],
      [gemma, 'projector-workshop', 2],
      [qwen, 'video-whiteboard', 3],
    ]);
    expect(result.counts.trials.observed).toBe(57);
  });

  test.concurrent('is refused when a retry repeats the attempt before it', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma }) => {
      const { attempts } = live(gemma, quiet).report.trials[0];
      attempts.unshift({ ...attempts[0], verdict: 'error', error: secret, records: [], findings: [] });
    });
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(about(result.reasons, 'reused-attempt')).toEqual([[gemma, 'quiet-video-busy', 1]]);
  });

  test.concurrent('proves no failure, when every failed trial is the same one', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma }) => {
      copyTrial(live(gemma, fern), 1, 2);
      copyTrial(live(gemma, fern), 1, 3);
    }, failing);
    expect(about(result.reasons, 'reused-execution')).toHaveLength(3);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
  });

  test.concurrent('leaves the failure of a trial with evidence of its own', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma }) => copyTrial(live(gemma, fern), 2, 3), failing);
    expect([status, result.verdict]).toEqual([1, 'failed']);
    const verdicts = result.reasons.filter((reason: any) => reason.code === 'trial-verdict');
    expect(verdicts.map((reason: any) => [reason.trial, reason.kind])).toEqual([
      [1, 'failed'],
      [2, 'incomplete'],
      [3, 'incomplete'],
    ]);
  });

  test.concurrent.each<[string, (saved: Saved) => void, string]>([
    ['whose process record is damaged', ({ runs }) => (runs[1].signal = 'SIGTERM'), 'process-contradiction'],
    [
      'that names the first model in its runs',
      ({ qwen }) => allRecords(qwen).forEach((record) => (record.provenance.requestedModel = gemma)),
      'requested-model',
    ],
  ])('does not clear a failure when the copy is in a report %s', { timeout: 60_000 }, async (_, change, code) => {
    const { status, result } = await checkWith((saved) => {
      for (const trial of [1, 2, 3])
        identify(lastAttempt(live(saved.qwen, fern), trial), identityOf(lastAttempt(live(saved.gemma, fern), trial)));
      change(saved);
    }, failing);
    expect(result.reasons).toContainEqual(expect.objectContaining({ code, model: qwen }));
    expect(about(result.reasons, 'reused-attempt')).toEqual([]);
    expect([status, result.verdict]).toEqual([1, 'failed']);
  });

  test.concurrent('is not three runs with one answer', { timeout: 60_000 }, async () => {
    const attempts = [1, 2, 3].map((trial) => lastAttempt(live(read(accepted, files[gemma]!), quiet), trial));
    const [answer, ...others] = attempts.map(({ records }) => records[0].output);
    expect(others).toEqual([answer, answer]);
    expect(new Set(attempts.flatMap((attempt) => Object.values(identityOf(attempt)))).size).toBe(6);
    expect((await checkWith(() => {})).status).toBe(0);
  });

  test.concurrent('is not a trial with several runs, or a run that it added', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma, qwen }) => {
      for (const report of [gemma, qwen]) {
        const saved = live(report, quiet);
        const { records } = lastAttempt(saved, 1);
        // Two runs in one trial, one of them recorded twice.
        const second = identify({ records: [structuredClone(records[0])] }, { execution: randomUUID() }).records[0];
        records.push(second, second);
        // One run, made outside the trials, that every trial has for reference.
        const shared = { ...structuredClone(second), testId: 'other', trialId: 'other' };
        for (const trial of [1, 2, 3]) lastAttempt(saved, trial).records.push(shared);
      }
    });
    expect(result.reasons).toEqual([]);
    expect(status).toBe(0);
    expect(result.counts.trials.observed).toBe(60);
  });
});

/** Neither an exit code nor a signal: the launcher couldn't start the process. */
const neverStarted = (run: any) => Object.assign(run, { status: null, signal: null });
describe('a process that never started', () => {
  test.concurrent('gives no evidence with the report of a wrong answer', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ runs }) => neverStarted(runs[0]), failing);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    const { reasons, models, counts } = result;
    expect(reasons.map(({ kind, code, model }: any) => [kind, code, model])).toEqual([
      ['incomplete', 'process-status', gemma],
      ['incomplete', 'report-unlaunched', gemma],
    ]);
    // What there is stays visible, and the other model keeps its own result.
    expect(models[0]).toMatchObject({ report: files[gemma], processStatus: null, reportStatus: 1, trials: 0 });
    expect(models[1]).toMatchObject({ scenarios: 10, trials: 30 });
    expect(counts).toMatchObject({ comparableScenarios: { observed: 0 }, trials: { observed: 30 } });
  });

  test.concurrent('gives no evidence with the report of a good run', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ runs }) => neverStarted(runs[1]));
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons).toContainEqual(expect.objectContaining({ code: 'report-unlaunched', model: qwen }));
    expect(result.models.map((model: any) => model.trials)).toEqual([30, 0]);
    expect(result.counts.combinations.observed).toBe(10);
  });

  test.concurrent('gives none for either model when both did not start', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ runs }) => runs.forEach(neverStarted), failing);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.counts.trials.observed).toBe(0);
  });

  test.concurrent('is still named when it left no report', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ dir, runs }) => {
      write(dir, 'runs.json', [neverStarted({ ...runs[0] }), runs[1]]);
      rmSync(join(dir, files[gemma]!));
    });
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons.map((reason: any) => reason.code)).toContain('process-status');
    expect(result.reasons.map((reason: any) => reason.code)).not.toContain('report-unlaunched');
  });

  test.concurrent('does not clear the failure of the other model', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(({ gemma, qwen, runs }) => {
      neverStarted(runs[1]);
      // Not even with a report that repeats the other's evidence.
      const [from, to] = [live(gemma, fern), live(qwen, fern)];
      for (const trial of [1, 2, 3]) identify(lastAttempt(to, trial), identityOf(lastAttempt(from, trial)));
    }, failing);
    expect([status, result.verdict]).toEqual([1, 'failed']);
    const own = result.reasons.filter((reason: any) => reason.model === gemma);
    expect(own.map((reason: any) => reason.kind)).toEqual(Array(6).fill('failed'));
  });

  test.concurrent('is not one that a signal ended after its report', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith(
      ({ runs }) => Object.assign(runs[0], { status: null, signal: 'SIGTERM' }),
      failing,
    );
    // The report is written after the last trial, so what it has was complete by then.
    expect([status, result.verdict]).toEqual([1, 'failed']);
    const kindOf = (code: string) => result.reasons.find((reason: any) => reason.code === code).kind;
    expect(kindOf('trial-verdict')).toBe('failed');
    expect(kindOf('process-status')).toBe('incomplete');
  });
});

/** Attempts of real runs. Each comes back with an identity of its own. */
const firstAttempt = async (behaviour: string, model: string) =>
  live(read((await runLive(behaviour)).dir, files[model]!), fern).report.trials[0].attempts[0];
const outage = () => firstAttempt('busy-once', qwen);
const interruption = () => firstAttempt('gemma-length', gemma);
/** Adds attempts before the last one of trial 1. */
async function checkHistory(side: 'gemma' | 'qwen', earlier: any[], base = accepted, trials = [1]) {
  return checkWith((saved) => {
    for (const trial of trials)
      live(saved[side], fern).report.trials[trial - 1].attempts.unshift(
        ...earlier.map((attempt) => {
          const own = separate(attempt);
          for (const record of own.records) record.trial = trial;
          return own;
        }),
      );
  }, base);
}
describe('the attempts before the last one', () => {
  test.concurrent('can be one outage', { timeout: 60_000 }, async () => {
    const { status, result } = await checkHistory('qwen', [await outage()]);
    expect(result.reasons).toEqual([]);
    expect([status, result.models[1].retries]).toEqual([0, 1]);
  });

  test.concurrent('can be an outage in every trial', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith((saved) => {
      for (const report of [saved.gemma, saved.qwen])
        for (const { report: item } of report.cases.filter(isLive))
          for (const { attempts } of item.trials)
            attempts.unshift({
              ...separate({ ...attempts[0], records: [] }),
              verdict: 'error',
              error: secret,
              findings: [],
            });
    });
    expect(result.reasons).toEqual([]);
    expect(status).toBe(0);
    expect(result.models.map((model: any) => [model.trials, model.retries])).toEqual([
      [30, 30],
      [30, 30],
    ]);
  });

  test.concurrent('are not more than the declared retries', { timeout: 60_000 }, async () => {
    const attempt = await outage();
    const { status, result } = await checkHistory('qwen', [attempt, attempt]);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons).toEqual([
      expect.objectContaining({
        kind: 'incomplete',
        code: 'too-many-attempts',
        model: qwen,
        case: 'video-whiteboard',
        trial: 1,
        expected: 2,
        observed: 3,
      }),
    ]);
    expect(result.models[1].trials).toBe(29);
  });

  test.concurrent('are not an interrupted reply', { timeout: 60_000 }, async () => {
    const attempt = await interruption();
    // Made by Circuit, which ended the trial with it.
    expect(attempt.verdict).toBe('error');
    const { status, result } = await checkHistory('gemma', [attempt]);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons).toEqual([
      expect.objectContaining({
        kind: 'incomplete',
        code: 'earlier-attempt',
        model: gemma,
        trial: 1,
        observed: 'interruption',
      }),
    ]);
    expect(result.models[0].trials).toBe(29);
  });

  test.concurrent.each([
    ['a critical violation', { critical: true }, 'critical violation'],
    ['a refused setup', { configurationError: true, error: undefined }, 'refused setup'],
    ['a failed cleanup', { cleanupErrors: [secret] }, 'failed cleanup'],
    [
      'a value that could not be recorded',
      { evidenceError: { code: 'x', path: '$', reason: secret, hint: secret } },
      'evidence error',
    ],
    ['a pass', { verdict: 'pass', error: undefined }, 'pass'],
    ['a failure', { verdict: 'fail' }, 'fail'],
    ['an inconclusive result', { verdict: 'inconclusive' }, 'inconclusive'],
  ])('are not %s', { timeout: 60_000 }, async (_, change, observed) => {
    const { status, stdout, result } = await checkHistory('qwen', [{ ...(await outage()), ...change }]);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons).toEqual([expect.objectContaining({ code: 'earlier-attempt', trial: 1, observed })]);
    expect(stdout).not.toContain(secret);
  });

  test.concurrent.each([
    ['completed', 'completed run', (record: any) => record],
    [
      'was cancelled',
      'cancelled run',
      (record: any) => {
        failRun(record);
        return { ...record, status: 'cancelled' };
      },
    ],
  ])('are not a run that %s', { timeout: 60_000 }, async (_, observed, change) => {
    const [record] = lastAttempt(live(read(accepted, files[qwen]!), fern), 1).records;
    const { status, result } = await checkHistory('qwen', [{ ...(await outage()), records: [change(record)] }]);
    expect(result.reasons).toEqual([expect.objectContaining({ code: 'earlier-attempt', trial: 1, observed })]);
    expect(status).toBe(3);
  });

  test.concurrent.each([
    ['a room that was not offered', 'gemma-invents'],
    ['no JSON', 'gemma-garbage'],
    ['a tool that was not offered', 'gemma-asks-tool'],
  ])('are not a complete answer with %s', { timeout: 60_000 }, async (_, behaviour) => {
    const attempt = await firstAttempt(behaviour, gemma);
    // Circuit's own verdict is a failure, which it never tries again. Only that is changed here.
    expect(attempt.verdict).toBe('fail');
    const { status, stdout, result } = await checkHistory('gemma', [{ ...attempt, verdict: 'error' }]);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons).toEqual([
      expect.objectContaining({
        kind: 'incomplete',
        code: 'earlier-attempt',
        model: gemma,
        case: 'video-whiteboard',
        trial: 1,
        attempt: 1,
        expected: 'outage',
        observed: 'rejected answer',
      }),
    ]);
    expect(result.counts.trials).toEqual({ expected: 60, observed: 59 });
    expect(stdout).not.toMatch(/Attic|marker-5f1c/);
  });

  test.concurrent('leave only the failures of other trials proven', { timeout: 60_000 }, async () => {
    const attempt = { ...(await firstAttempt('gemma-invents', gemma)), verdict: 'error' };
    const every = await checkHistory('gemma', [attempt], failing, [1, 2, 3]);
    expect([every.status, every.result.verdict]).toEqual([3, 'incomplete']);
    const one = await checkHistory('gemma', [attempt], failing, [1]);
    expect([one.status, one.result.verdict]).toEqual([1, 'failed']);
    expect(one.result.reasons).toContainEqual(
      expect.objectContaining({ kind: 'incomplete', code: 'earlier-attempt', trial: 1 }),
    );
    const verdicts = one.result.reasons.filter((reason: any) => reason.code === 'trial-verdict');
    expect(verdicts.map((reason: any) => [reason.trial, reason.kind])).toEqual([
      [1, 'incomplete'],
      [2, 'failed'],
      [3, 'failed'],
    ]);
  });

  /** An outage of one model as the other one's report has it, with or without another name in it. */
  const outageOf = async (requestedModel: string | null) => {
    const attempt = structuredClone(await outage());
    for (const record of attempt.records) record.provenance.requestedModel = requestedModel;
    return attempt;
  };

  test.concurrent.each([
    ['qwen', qwen, gemma],
    ['gemma', gemma, qwen],
  ] as const)('ask the same model as the last one, for %s', { timeout: 60_000 }, async (side, model, other) => {
    const same = await checkHistory(side, [await outageOf(model)]);
    expect([same.status, same.result.reasons]).toEqual([0, []]);
    const { status, result } = await checkHistory(side, [await outageOf(other)]);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    expect(result.reasons).toEqual([
      expect.objectContaining({
        kind: 'incomplete',
        code: 'requested-model',
        model,
        case: 'video-whiteboard',
        trial: 1,
        attempt: 1,
        expected: model,
        observed: other,
      }),
    ]);
    expect(result.counts.trials.observed).toBe(59);
  });

  test.concurrent.each([
    ['another model', gemma, ['requested-model']],
    ['no model', null, []],
  ])('are not one attempt with %s in three trials', { timeout: 60_000 }, async (_, name, others) => {
    const attempt = await outageOf(name);
    const { status, result } = await checkWith(({ qwen }) => {
      for (const { trial, attempts } of live(qwen, fern).report.trials) {
        const copy = structuredClone(attempt);
        for (const record of copy.records) record.trial = trial;
        attempts.unshift(copy);
      }
    });
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
    for (const code of ['reused-attempt', 'reused-execution', ...others])
      expect(about(result.reasons, code)).toEqual([1, 2, 3].map((trial) => [qwen, 'video-whiteboard', trial]));
    expect(result.models.map((model: any) => model.trials)).toEqual([30, 27]);
  });

  test.concurrent('can have no record, no model, or a record of another test', { timeout: 60_000 }, async () => {
    const empty = await checkHistory('qwen', [{ ...(await outage()), records: [] }]);
    expect([empty.status, empty.result.reasons]).toEqual([0, []]);
    const unnamed = await checkHistory('qwen', [await outageOf(null)]);
    expect([unnamed.status, unnamed.result.reasons]).toEqual([0, []]);
    const { status, result } = await checkWith((saved) => {
      for (const report of [saved.gemma, saved.qwen]) {
        const { attempts } = live(report, fern).report.trials[0];
        const [record] = structuredClone(attempts[0].records);
        Object.assign(record, { testId: 'other', trialId: 'other' });
        record.provenance.requestedModel = 'other:1b';
        attempts.unshift({
          ...separate({ ...attempts[0], records: [] }),
          verdict: 'error',
          error: secret,
          findings: [],
          records: [record],
        });
      }
    });
    expect([status, result.reasons]).toEqual([0, []]);
  });

  test.concurrent('do not clear the failure of the other model', { timeout: 60_000 }, async () => {
    const { status, result } = await checkWith((saved) => {
      // The failed attempts of the first model, as earlier ones of the second.
      for (const trial of [1, 2, 3]) {
        const copy = { ...structuredClone(lastAttempt(live(saved.gemma, fern), trial)), verdict: 'error' };
        live(saved.qwen, fern).report.trials[trial - 1].attempts.unshift(copy);
      }
    }, failing);
    expect([status, result.verdict]).toEqual([1, 'failed']);
    expect(about(result.reasons, 'requested-model')).toEqual(
      [1, 2, 3].map((trial) => [qwen, 'video-whiteboard', trial]),
    );
    const own = result.reasons.filter((reason: any) => reason.model === gemma);
    expect(own.map((reason: any) => reason.kind)).toEqual(Array(6).fill('failed'));
  });

  test.concurrent('make a failure unproven when they are impossible', { timeout: 60_000 }, async () => {
    const attempt = await interruption();
    const { status, result } = await checkHistory('gemma', [attempt], failing, [1, 2, 3]);
    expect(result.reasons.filter((reason: any) => reason.code === 'earlier-attempt')).toHaveLength(3);
    expect([status, result.verdict]).toEqual([3, 'incomplete']);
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
  const { status, result } = await checkWith(() => {}, accepted, other);
  expect(status).toBe(3);
  expect(result.reasons).toContainEqual(
    expect.objectContaining({ code: 'revision', model: qwen, trial: 3, expected: other, observed: project.revision }),
  );
  expect(existsSync(join(accepted, 'acceptance.json'))).toBe(true);
});
