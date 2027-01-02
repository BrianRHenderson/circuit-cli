// Which live model calls got no reply, as an attempt keeps it. Verdicts, retries and records stay as they are.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { generateText } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import OpenAI from 'openai';
import { wrapAiAgent } from '../src/ai.js';
import {
  createEnvironment,
  defineAdapter,
  InfrastructureError,
  runAgent,
  runTrials,
  type Adapter,
  type Environment,
  type ExecutionContext,
  type RunOptions,
  type TrialReport,
} from '../src/index.js';
import { LiveCalls } from '../src/execution/live-calls.js';
import { ModelInterruptedError } from '../src/internal.js';
import { wrapOpenAI } from '../src/openai.js';
import type { Attempt, TrialEnvironment, TrialOptions } from '../src/trials.js';
import { providerError } from './support/ai-sdk.js';

let server: Server;
let base = '';
let refused = '';
const address = (of: Server) => `http://127.0.0.1:${(of.address() as AddressInfo).port}`;
beforeAll(async () => {
  // `/hang` takes the request and never answers.
  server = createServer((request, response) => {
    const [, kind, arg] = request.url!.split('/');
    if (kind === 'status') response.writeHead(Number(arg)).end('{}');
    else if (kind !== 'hang') response.end(JSON.stringify({ text: 'right' }));
  });
  const closed = createServer();
  await Promise.all([server, closed].map((each) => new Promise<void>((done) => each.listen(0, '127.0.0.1', done))));
  base = address(server);
  refused = address(closed);
  await new Promise((done) => closed.close(done));
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

type Agent = Adapter<null, unknown>;
const agent = (execute: (context: ExecutionContext) => Promise<unknown>, more: Partial<Agent> = {}): Agent =>
  defineAdapter<null, unknown>({
    name: 'agent',
    capabilities: { tools: 'complete', models: 'complete', live: true },
    execute: (_, context) => execute(context),
    ...more,
  });
/** One live call over HTTP. `limit` is the application's own. */
const ask = (context: ExecutionContext, path: string, limit?: number) =>
  context.callModel(path, async (signal) => {
    const reply = await fetch(path.startsWith('http') ? path : base + path, {
      signal: limit ? AbortSignal.any([signal, AbortSignal.timeout(limit)]) : signal,
    });
    if (!reply.ok) throw Object.assign(Error('refused'), { status: reply.status });
    return { result: { type: 'text', text: ((await reply.json()) as { text: string }).text } };
  });
const calling = (path: string) => agent((context) => ask(context, path));
const throws = (error: unknown) =>
  agent((context) =>
    context.callModel(null, async () => {
      throw error;
    }),
  );

interface Settings extends Partial<TrialOptions> {
  limit?: number;
  mode?: 'mock' | 'live';
}
const evidence = ({ verdict, failure, unansweredCalls }: Attempt) => ({
  verdict,
  failure,
  unanswered: unansweredCalls?.map(({ calls, replies }) => [calls, replies]),
});
/** Every attempt of every trial, in order. */
const evidenceOf = (report: TrialReport) => report.trials.flatMap(({ attempts }) => attempts.map(evidence));
const nothing = { failure: undefined, unanswered: undefined };
/** One call without a reply, which ended the attempt, after `replies` others. */
const noReply = (failure: object, replies = 0) => ({
  failure: { stage: 'model-call', replies, ...failure },
  unanswered: [[replies + 1, replies]],
});
/** The same, in an attempt that it didn't end. */
const handled = { failure: undefined, unanswered: [[1, 0]] };
const silent = (executionId: string) => [{ executionId, calls: 1, replies: 0 }];

/** Runs an agent and keeps its record with the attempt, as a test does. */
async function recorded(target: Agent, env: TrialEnvironment, options: Partial<RunOptions<null>> = {}) {
  try {
    const record = await runAgent(target, { input: null, mode: 'live', ...options }, env);
    env.records.push(record);
    return record;
  } catch (error) {
    env.records.push((error as { execution: TrialEnvironment['records'][number] }).execution);
    throw error;
  }
}
/** One trial, retried once. */
const trialOf = (target: Agent, { limit, mode = 'live', ...options }: Settings = {}) =>
  runTrials(async (env) => void (await recorded(target, env, { mode, ...(limit && { timeout: limit }) })), {
    trials: 1,
    retries: 1,
    ...options,
  });

describe('what ended the attempt', () => {
  const never = { isInfrastructure: () => false };
  type Row = [name: string, target: () => Agent, limit: number, verdict: string, evidence: object, attempts: number];
  test.each<Row>([
    ['an HTTP 404', () => calling('/status/404'), 0, 'fail', noReply({ kind: 'rejected', status: 404 }), 1],
    ['an HTTP 503, twice', () => calling('/status/503'), 0, 'error', noReply({ kind: 'rejected', status: 503 }), 2],
    [
      "a 503 that the adapter calls the agent's failure",
      () => agent((ctx) => ask(ctx, '/status/503'), never),
      0,
      'fail',
      noReply({ kind: 'rejected', status: 503 }),
      1,
    ],
    [
      'a refused connection',
      () => calling(refused),
      0,
      'error',
      noReply({ kind: 'connection', code: 'ECONNREFUSED' }),
      2,
    ],
    ["Circuit's timeout during a call", () => calling('/hang'), 60, 'fail', noReply({ kind: 'timeout' }), 1],
    [
      "the application's own timeout, wrapped",
      () =>
        agent((ctx) =>
          ask(ctx, '/hang', 40).catch((cause) => {
            throw Error('Gave up', { cause });
          }),
        ),
      0,
      'fail',
      noReply({ kind: 'timeout' }),
      1,
    ],
    [
      'a timeout after a reply',
      () => agent((ctx) => ask(ctx, '/say').then(() => ask(ctx, '/hang'))),
      250,
      'fail',
      noReply({ kind: 'timeout' }, 1),
      1,
    ],
  ])('%s', async (_, target, limit, verdict, expected, count) => {
    const report = await trialOf(target(), { limit });
    expect(evidenceOf(report)).toEqual(Array.from({ length: count }, () => ({ verdict, ...expected })));
    for (const { records, unansweredCalls } of report.trials[0]!.attempts)
      expect(unansweredCalls!.map(({ executionId }) => executionId)).toEqual(records.map(({ id }) => id));
    // Only the attempts have it. The trial repeats nothing of the last one.
    for (const key of ['failure', 'unansweredCalls']) expect(report.trials[0]).not.toHaveProperty(key);
  });

  test('an error of the OpenAI SDK, which only names its class', async () => {
    const through = (baseURL: string) =>
      agent((ctx) =>
        wrapOpenAI(new OpenAI({ apiKey: 'unused', baseURL, timeout: 40 }), ctx).chat.completions.create({
          model: 'm',
          messages: [],
        }),
      );
    const [slow] = evidenceOf(await trialOf(through(base + '/hang')));
    expect(slow!.failure).toEqual({ stage: 'model-call', kind: 'timeout', replies: 0 });
    const [gone] = evidenceOf(await trialOf(through(refused)));
    expect(gone!.failure).toEqual({ stage: 'model-call', kind: 'connection', code: 'ECONNREFUSED', replies: 0 });
  });

  test('an outage that the AI SDK retried counts every call', async () => {
    const live = new MockLanguageModelV3({
      doGenerate: async () => {
        throw providerError({ statusCode: 503 });
      },
    });
    const retried = wrapAiAgent<null, string>({
      name: 'retried',
      live,
      run: async (_input, { model }) => (await generateText({ model, prompt: 'hi' })).text,
    });
    expect(evidenceOf(await trialOf(retried as Agent, { retries: 0 }))).toEqual([
      { verdict: 'error', ...noReply({ kind: 'rejected', status: 503 }), unanswered: [[3, 0]] },
    ]);
  });

  const cyclic = Error('outer') as Error & { cause?: unknown };
  cyclic.cause = Object.assign(Error('inner'), { cause: cyclic });
  const unreadable = Error('unreadable');
  for (const key of ['status', 'cause'])
    Object.defineProperty(unreadable, key, {
      get() {
        throw Error('not for you');
      },
    });
  test.each<[string, unknown, string]>([
    ['a message that only mentions a timeout', Error('Request timeout after 20 s'), 'fail'],
    ['a bare abort', new DOMException('This operation was aborted', 'AbortError'), 'fail'],
    ['a message of a failed fetch, without a code', new TypeError('fetch failed'), 'error'],
    ['a code that says nothing about it', Object.assign(Error('no'), { code: 'sk-secret-code-1234' }), 'fail'],
    ['a status that is no HTTP error', Object.assign(Error('no'), { status: 7 }), 'fail'],
    ['a cause that leads back', cyclic, 'fail'],
    ['a getter that throws', unreadable, 'fail'],
  ])('%s proves no cause', async (_, error, verdict) => {
    expect(evidenceOf(await trialOf(throws(error), { retries: 0 }))).toEqual([
      { verdict, ...noReply({ kind: 'unknown' }) },
    ]);
  });

  test('keeps nothing that the provider wrote', async () => {
    const inner = Object.assign(Error('inner-secret'), { status: 401, code: 'inner-code' });
    const error = Object.assign(Error('outer-secret', { cause: inner }), { code: 'x' });
    expect(evidenceOf(await trialOf(throws(error)))[0]!.failure).toEqual({
      stage: 'model-call',
      kind: 'rejected',
      status: 401,
      replies: 0,
    });
  });
});

// 1.0.0 had no observer, and an adapter's rule was the first to read a status. The expected results are those of 1.0.0.
describe('an error with getters is judged as without the observer', () => {
  /** A value that only the first read gets. */
  function once(key: string, value: unknown) {
    let reads = 0;
    return Object.defineProperty(Error('down'), key, { get: () => (reads++ ? undefined : value) });
  }
  /** The first live call fails with `error`, and every later one gets a reply. */
  async function recovering(error: unknown, more: Partial<Agent> = {}) {
    let sent = 0;
    const origins: unknown[] = [];
    const target = agent(
      (ctx) =>
        ctx.callModel(null, async () => {
          if (!sent++) throw error;
          return { result: { type: 'text', text: 'right' }, usage: { cost: 2, source: 'provider' } };
        }),
      more,
    );
    const report = await runTrials(
      async (env) => {
        await recorded(target, env).catch((thrown) => {
          origins.push(thrown.origin);
          throw thrown;
        });
      },
      { trials: 1, retries: 1 },
    );
    return { report, sent, origins };
  }

  test.each<[string, unknown]>([
    ['status', 503],
    ['statusCode', 503],
    ['code', 'ECONNREFUSED'],
  ])('a %s that can be read once is still an outage', async (key, value) => {
    const { report, sent, origins } = await recovering(once(key, value));
    expect([sent, origins]).toEqual([2, ['infrastructure']]);
    expect(report).toMatchObject({
      verdict: 'pass',
      passed: 1,
      conclusiveSuccessInterval: { total: 1 },
      metrics: { modelCalls: 2, partialCost: 2 },
    });
    // It can't say more than that, and it still counts the call.
    expect(evidenceOf(report)).toEqual([
      { verdict: 'error', ...noReply({ kind: 'unknown' }) },
      { verdict: 'pass', ...nothing },
    ]);
  });

  test("the adapter's rule reads it first, and decides", async () => {
    const seen: unknown[] = [];
    const isInfrastructure = (error: unknown) => {
      seen.push((error as { status: unknown }).status);
      return false;
    };
    const { report, sent, origins } = await recovering(once('status', 503), { isInfrastructure });
    expect([report.verdict, evidenceOf(report).length, sent, origins, seen]).toEqual(['fail', 1, 1, ['agent'], [503]]);
  });

  test('the observer runs no getter', () => {
    const read: string[] = [];
    const error = Error('down');
    for (const key of ['name', 'message', 'status', 'statusCode', 'code', 'cause', 'lastError', 'stack'])
      Object.defineProperty(error, key, { get: () => void read.push(key) });
    const live = new LiveCalls('run', createEnvironment());
    live.send();
    live.fail(error);
    live.explain(Error('Agent failed'), error, false);
    expect(live.unanswered).toEqual({ executionId: 'run', calls: 1, replies: 0 });
    expect(read).toEqual([]);
  });
});

describe('nothing to report', () => {
  const hangs = () => new Promise(() => {});
  const interrupted = {
    chat: {
      completions: {
        create: async (_request: unknown) => ({
          model: 'm',
          choices: [{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: 'half' } }],
        }),
      },
    },
  };
  test.each<[string, () => Agent, Settings, string]>([
    ['a reply', () => calling('/say'), {}, 'pass'],
    ['an agent that hangs without a call', () => agent(hangs), { limit: 30 }, 'fail'],
    ['an agent that hangs after its reply', () => agent((ctx) => ask(ctx, '/say').then(hangs)), { limit: 250 }, 'fail'],
    [
      "the agent's own 404 after a reply",
      () =>
        agent(async (ctx) => {
          await ask(ctx, '/say');
          throw Object.assign(Error('No such order'), { status: 404 });
        }),
      {},
      'fail',
    ],
    [
      'an interrupted reply',
      () => agent((ctx) => wrapOpenAI(interrupted, ctx).chat.completions.create({ model: 'm', messages: [] })),
      {},
      'error',
    ],
    ['an interruption that the call itself reports', () => throws(new ModelInterruptedError('length')), {}, 'error'],
    ['a live call without a provider', () => agent((ctx) => ctx.callModel()), {}, 'fail'],
    ['a scripted call that fails', () => throws(null), { mode: 'mock' }, 'fail'],
  ])('%s', async (_, target, settings, verdict) => {
    expect(evidenceOf(await trialOf(target(), settings))).toEqual([{ verdict, ...nothing }]);
  });

  test('a tool that fails, and a call that the budget refused', async () => {
    const failing = agent((ctx) => ctx.callTool('save', {}));
    const report = await runTrials(
      async (env) => {
        env.tools.intercept('save', () => {
          throw Object.assign(Error('disk'), { status: 503 });
        });
        if (env.trial === 1) await recorded(failing, env);
        await recorded(calling('/say'), env, { budget: { modelCalls: 0 } });
      },
      { trials: 2, retries: 1 },
    );
    expect(evidenceOf(report)).toEqual([1, 2].map(() => ({ verdict: 'fail', ...nothing })));
  });
});

describe('calls and executions stay apart', () => {
  test('an agent that handles a failed call passes, without a failure and without a retry', async () => {
    const target = agent((ctx) => ask(ctx, '/status/503').catch(() => 'fallback'));
    expect(evidenceOf(await trialOf(target))).toEqual([{ verdict: 'pass', ...handled }]);
  });

  test('a later answer does not hide an execution that got none', async () => {
    const report = await runTrials(
      async (env) => {
        await recorded(calling('/status/404'), env).catch(() => {});
        await recorded(calling('/say'), env);
      },
      { trials: 1 },
    );
    expect(evidenceOf(report)).toEqual([{ verdict: 'pass', ...handled }]);
    const [{ unansweredCalls, records }] = report.trials[0]!.attempts as [Attempt];
    expect(unansweredCalls).toEqual(silent(records[0]!.id));
  });

  test('what arrives after the timeout changes nothing', async () => {
    let answer = () => {};
    const late = new Promise<void>((done) => (answer = done));
    const ignoring = agent((ctx) =>
      ctx.callModel(null, async () => {
        await late;
        return { result: { type: 'text', text: 'too late' } };
      }),
    );
    const report = await runTrials(
      async (env) => {
        const error = await recorded(ignoring, env, { timeout: 30 }).catch((thrown: unknown) => thrown);
        answer();
        // Lets the reply settle before the attempt ends.
        await new Promise((done) => setTimeout(done, 20));
        throw error;
      },
      { trials: 1 },
    );
    expect(evidenceOf(report)).toEqual([{ verdict: 'fail', ...noReply({ kind: 'timeout' }) }]);
    const [record] = report.trials[0]!.attempts[0]!.records;
    expect(record!.events.map(({ type }) => type)).not.toContain('model.responded');
  });

  test("a trial's own timeout keeps what the call was doing", async () => {
    const report = await trialOf(calling('/hang'), { timeout: 60 });
    expect(evidenceOf(report)).toEqual([{ verdict: 'error', ...handled }]);
  });

  test('so does a cancellation from outside', async () => {
    const cancelled = new AbortController();
    const hanging = agent((ctx) =>
      ctx.callModel(null, () => {
        setTimeout(() => cancelled.abort(Error('stop')));
        return new Promise(() => {});
      }),
    );
    const report = await runTrials(async (env) => void (await recorded(hanging, env, { signal: cancelled.signal })), {
      trials: 1,
      retries: 1,
    });
    expect(evidenceOf(report)).toEqual([{ verdict: 'error', ...handled }]);
  });

  test('parallel calls in concurrent trials are counted by their own operations', async () => {
    // Trial n sends n calls at once, and the first one is refused in every second trial.
    const report = await runTrials(
      async (env) => {
        const paths = Array.from({ length: env.trial }, (_, index) =>
          index || env.trial % 2 ? '/say' : '/status/404',
        );
        const all = agent((ctx) => Promise.allSettled(paths.map((path) => ask(ctx, path))).then(() => 'done'));
        await recorded(all, env);
      },
      { trials: 6, concurrency: 6 },
    );
    expect(evidenceOf(report)).toEqual(
      [1, 2, 3, 4, 5, 6].map((trial) => ({
        verdict: 'pass',
        failure: undefined,
        unanswered: trial % 2 ? undefined : [[trial, trial - 1]],
      })),
    );
    for (const { attempts } of report.trials) {
      const { records, unansweredCalls } = attempts[0]!;
      const { id, events } = records[0]!;
      const count = (type: string) => events.filter((event) => event.type === type).length;
      const [calls, replies] = [count('model.requested'), count('model.responded')];
      expect(unansweredCalls).toEqual(calls === replies ? undefined : [{ executionId: id, calls, replies }]);
    }
  });
});

describe('each attempt owns its calls', () => {
  /** A controller that refuses its first call, and each one for `refused`. */
  function connected() {
    const shared = createEnvironment();
    let sent = 0;
    shared.model.connect(async (path) => {
      if (path === 'refused' || !sent++) throw Object.assign(Error('busy'), { status: 503 });
      return { result: { type: 'text', text: 'right' } };
    });
    return shared;
  }
  const asking = (path = '') => agent((ctx) => ctx.callModel(path));

  test.each<[string, (env: TrialEnvironment, shared: Environment) => Environment]>([
    ['in the place of its own', (env, { model }) => Object.assign(env, { model })],
    ['in a copy of its environment', (env, { model }) => ({ ...env, model })],
    ['in a copy with both controllers', (env, shared) => ({ ...env, ...shared })],
    ['in an environment of its own', (_, shared) => shared],
  ])('with a controller that is used again, %s', async (_, environment) => {
    const shared = connected();
    const report = await runTrials(
      async (env) => {
        const given = Object.assign(environment(env, shared), { records: env.records });
        await recorded(asking(), given as TrialEnvironment);
      },
      { trials: 3, retries: 1 },
    );
    expect(evidenceOf(report)).toEqual([
      { verdict: 'error', ...noReply({ kind: 'rejected', status: 503 }) },
      ...[1, 2, 3].map(() => ({ verdict: 'pass', ...nothing })),
    ]);
    const [trial] = report.trials;
    expect(trial!.attempts[0]!.unansweredCalls).toEqual(silent(trial!.attempts[0]!.records[0]!.id));
  });

  test('when concurrent trials run the agents of each other', async () => {
    const { model } = connected();
    // Like a queue: what a trial puts in runs inside of whichever trial is next.
    const queue: (() => void)[] = [];
    const report = await runTrials(
      async (env) => {
        const path = env.trial === 1 ? 'refused' : '';
        const run = () => recorded(asking(path), { ...env, model }).catch(() => {});
        const done = new Promise((resolve) => queue.push(() => resolve(run())));
        if (queue.length === 2) for (const start of queue) start();
        await done;
        if (env.trial === 2) await run();
      },
      { trials: 2, concurrency: 2 },
    );
    // The first call of the second trial gets no reply, and its second one does.
    const attempts = report.trials.map(({ attempts }) => attempts[0]!);
    for (const { records, unansweredCalls } of attempts) expect(unansweredCalls).toEqual(silent(records[0]!.id));
    expect(attempts.map(({ records }) => records.length)).toEqual([1, 2]);
  });

  /** Runs one execution per attempt, all with a copy of the first attempt's environment. True is a refused call. */
  async function withCopy(refusals: boolean[], options: TrialOptions) {
    const ids: string[] = [];
    let copy: TrialEnvironment | undefined;
    const report = await runTrials(async (env) => {
      copy ??= { ...env };
      const target = agent((ctx) => ask(ctx, refusals[ids.length] ? '/status/404' : '/say').catch(() => 'fallback'));
      ids.push((await runAgent(target, { input: null, mode: 'live' }, copy)).id);
      if (options.retries && ids.length === 1) throw new InfrastructureError('down');
    }, options);
    return { ids, copy: copy!, report };
  }
  test.each([
    ['both trials', [true, true], { trials: 2 }],
    ['the second trial', [false, true], { trials: 2 }],
    ['the first attempt', [true, false], { trials: 1, retries: 1 }],
    ['the retry', [false, true], { trials: 1, retries: 1 }],
  ])('with a copy of an environment from before, when %s got no reply', async (_, refusals, options) => {
    const { ids, report } = await withCopy(refusals, options);
    const calls = report.trials.flatMap(({ attempts }) => attempts.map(({ unansweredCalls }) => unansweredCalls));
    expect(calls).toEqual(refusals.map((isRefused, index) => (isRefused ? silent(ids[index]!) : undefined)));
  });

  test('when an execution sends a call after its attempt ended, which belongs to no one', async () => {
    // The first trial doesn't wait for its execution, which sends its call while the second one runs.
    let second = () => {};
    const started = new Promise<void>((done) => (second = done));
    let late: Promise<unknown> | undefined;
    const waiting = agent((ctx) => started.then(() => ask(ctx, '/status/404')).catch(() => 'late'));
    const report = await runTrials(
      async (env) => {
        if (env.trial === 1) {
          late = runAgent(waiting, { input: null, mode: 'live' }, env);
          return;
        }
        second();
        expect(await late).toMatchObject({ output: 'late', metrics: { modelCalls: 1 } });
      },
      { trials: 2 },
    );
    expect(evidenceOf(report)).toEqual([1, 2].map(() => ({ verdict: 'pass', ...nothing })));
  });

  test('and nothing keeps an execution that has ended, or changes its report', async () => {
    const shared = connected();
    await runAgent(asking(), { input: null, mode: 'live' }, shared).catch(() => {});
    // Sees an observer in any list or set, wherever Circuit puts it. A look into its own set would miss another one.
    const containers = new Set<Iterable<unknown>>();
    const { push } = Array.prototype;
    const { add } = Set.prototype;
    const kept = () =>
      [...containers].flatMap((container) => [...container]).filter((item) => item instanceof LiveCalls).length;
    const many = async (env: Environment, path?: string) => {
      for (let count = 0; count < 30; count++)
        await runAgent(asking(path), { input: null, mode: 'live' }, env).catch(() => {});
      return kept();
    };
    Array.prototype.push = function (...items: unknown[]) {
      if (items[0] instanceof LiveCalls) add.call(containers, this);
      return push.apply(this, items);
    };
    Set.prototype.add = function (item: unknown) {
      if (item instanceof LiveCalls) add.call(containers, this);
      return add.call(this, item);
    };
    try {
      const alone = await many(shared);
      let inTrial: number | undefined;
      await runTrials(async (env) => void (inTrial = await many({ ...env, model: shared.model })), { trials: 1 });
      const { copy, report } = await withCopy([true, true], { trials: 2 });
      const ended = kept();
      const before = structuredClone(report.trials);
      const later = await many({ ...copy, model: shared.model }, 'refused');
      expect({ alone, inTrial, ended, later }).toEqual({ alone: 0, inTrial: 0, ended: 0, later: 0 });
      expect(report.trials).toEqual(before);
    } finally {
      Array.prototype.push = push;
      Set.prototype.add = add;
    }
  });
});
