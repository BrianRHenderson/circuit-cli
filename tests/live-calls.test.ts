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
/** Runs an agent in a trial, as a test does, and returns its attempts. */
async function attemptsOf(target: Agent, { limit, mode = 'live', ...options }: Settings = {}) {
  const report = await runTrials(
    async (env) => void (await recorded(target, env, { mode, ...(limit && { timeout: limit }) })),
    { trials: 1, retries: 1, ...options },
  );
  return report.trials[0]!.attempts;
}
async function recorded(
  target: Agent,
  env: TrialEnvironment,
  options: { mode?: 'mock' | 'live'; timeout?: number; budget?: { modelCalls: number } } = {},
) {
  try {
    const record = await runAgent(target, { input: null, mode: 'live', ...options }, env);
    env.records.push(record);
    return record;
  } catch (error) {
    env.records.push((error as { execution: TrialEnvironment['records'][number] }).execution);
    throw error;
  }
}
const evidence = ({ verdict, failure, unansweredCalls }: Attempt) => ({
  verdict,
  failure,
  unanswered: unansweredCalls?.map(({ calls, replies }) => [calls, replies]),
});
const nothing = { failure: undefined, unanswered: undefined };
const noReply = (failure: object) => ({
  failure: { stage: 'model-call', replies: 0, ...failure },
  unanswered: [[1, 0]],
});

describe('what ended the attempt', () => {
  test.each<[string, () => Agent, Settings, object, number]>([
    [
      'an HTTP 404',
      () => agent((ctx) => ask(ctx, '/status/404')),
      {},
      { verdict: 'fail', ...noReply({ kind: 'rejected', status: 404 }) },
      1,
    ],
    [
      'an HTTP 503, in each attempt',
      () => agent((ctx) => ask(ctx, '/status/503')),
      {},
      { verdict: 'error', ...noReply({ kind: 'rejected', status: 503 }) },
      2,
    ],
    [
      "a 503 that the adapter calls the agent's failure",
      () => agent((ctx) => ask(ctx, '/status/503'), { isInfrastructure: () => false }),
      {},
      { verdict: 'fail', ...noReply({ kind: 'rejected', status: 503 }) },
      1,
    ],
    [
      'a refused connection',
      () => agent((ctx) => ask(ctx, refused)),
      {},
      { verdict: 'error', ...noReply({ kind: 'connection', code: 'ECONNREFUSED' }) },
      2,
    ],
    [
      "Circuit's timeout during a call",
      () => agent((ctx) => ask(ctx, '/hang')),
      { limit: 60 },
      { verdict: 'fail', ...noReply({ kind: 'timeout' }) },
      1,
    ],
    [
      "the application's own timeout, wrapped",
      () =>
        agent((ctx) =>
          ask(ctx, '/hang', 40).catch((cause) => {
            throw Error('Gave up', { cause });
          }),
        ),
      {},
      { verdict: 'fail', ...noReply({ kind: 'timeout' }) },
      1,
    ],
    [
      'a timeout after a reply',
      () =>
        agent(async (ctx) => {
          await ask(ctx, '/say');
          return ask(ctx, '/hang');
        }),
      { limit: 250 },
      { verdict: 'fail', failure: { stage: 'model-call', kind: 'timeout', replies: 1 }, unanswered: [[2, 1]] },
      1,
    ],
  ])('%s', async (_, target, settings, expected, count) => {
    const attempts = await attemptsOf(target(), settings);
    expect(attempts.map(evidence)).toEqual(Array.from({ length: count }, () => expected));
    for (const { records, unansweredCalls } of attempts)
      expect(unansweredCalls!.map(({ executionId }) => executionId)).toEqual(records.map(({ id }) => id));
  });

  test('an error of the OpenAI SDK, which only names its class', async () => {
    const through = (baseURL: string) =>
      agent((ctx) =>
        wrapOpenAI(new OpenAI({ apiKey: 'unused', baseURL, timeout: 40 }), ctx).chat.completions.create({
          model: 'm',
          messages: [],
        }),
      );
    const [slow] = await attemptsOf(through(base + '/hang'));
    expect(slow!.failure).toEqual({ stage: 'model-call', kind: 'timeout', replies: 0 });
    const [gone] = await attemptsOf(through(refused));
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
    const [attempt] = await attemptsOf(retried as Agent, { retries: 0 });
    expect(evidence(attempt!)).toEqual({
      verdict: 'error',
      failure: { stage: 'model-call', kind: 'rejected', status: 503, replies: 0 },
      unanswered: [[3, 0]],
    });
  });

  test.each<[string, unknown]>([
    ['a message that only mentions a timeout', Error('Request timeout after 20 s')],
    ['a bare abort', new DOMException('This operation was aborted', 'AbortError')],
    ['a message of a failed fetch, without a code', new TypeError('fetch failed')],
    ['a code that says nothing about the connection', Object.assign(Error('no'), { code: 'sk-secret-code-1234' })],
    ['a status that is no HTTP error', Object.assign(Error('no'), { status: 7 })],
  ])('%s proves no cause', async (_, error) => {
    const [attempt] = await attemptsOf(throws(error), { retries: 0 });
    expect(attempt!.failure).toEqual({ stage: 'model-call', kind: 'unknown', replies: 0 });
  });

  test('a cyclic cause and a getter that throws leave the original failure', async () => {
    const cyclic = Error('outer') as Error & { cause?: unknown };
    cyclic.cause = Object.assign(Error('inner'), { cause: cyclic });
    const unreadable = Object.defineProperties(Error('unreadable'), {
      status: {
        get() {
          throw Error('no status');
        },
      },
      cause: {
        get() {
          throw Error('no cause');
        },
      },
    });
    for (const error of [cyclic, unreadable]) {
      const [attempt] = await attemptsOf(throws(error), { retries: 0 });
      expect(attempt!.failure).toEqual({ stage: 'model-call', kind: 'unknown', replies: 0 });
      expect(attempt!.verdict).toBe('fail');
    }
  });

  test('keeps nothing that the provider wrote', async () => {
    const inner = Object.assign(Error('inner-secret'), { status: 401, code: 'inner-code' });
    const [attempt] = await attemptsOf(throws(Object.assign(Error('outer-secret', { cause: inner }), { code: 'x' })));
    expect(attempt!.failure).toEqual({ stage: 'model-call', kind: 'rejected', status: 401, replies: 0 });
  });
});

// 1.0.0 had no observer, and an adapter's rule was the first to read a status. The expected results are those of 1.0.0.
describe('an error with getters is judged as without the observer', () => {
  /** A value that only the first read gets. */
  function once(key: string, value: unknown) {
    let reads = 0;
    return Object.defineProperty(Error('down'), key, { get: () => (reads++ ? undefined : value) });
  }
  const outcome = ({ trials }: Awaited<ReturnType<typeof runTrials>>) =>
    trials[0]!.attempts.map(({ verdict, records }) => [verdict, records[0]!.metrics.modelCalls]);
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
      (env) =>
        recorded(target, env).then(
          () => {},
          (thrown) => {
            origins.push(thrown.origin);
            throw thrown;
          },
        ),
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
    expect([outcome(report), sent, origins]).toEqual([
      [
        ['error', 1],
        ['pass', 1],
      ],
      2,
      ['infrastructure'],
    ]);
    const { verdict, passed, conclusiveSuccessInterval, metrics } = report;
    expect({ verdict, passed, total: conclusiveSuccessInterval?.total, known: metrics.partialCost }).toEqual({
      verdict: 'pass',
      passed: 1,
      total: 1,
      known: 2,
    });
    // It can't say more than that, and it still counts the call.
    expect(report.trials[0]!.attempts.map(evidence)).toEqual([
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
    expect([outcome(report), sent, origins, seen]).toEqual([[['fail', 1]], 1, ['agent'], [503]]);
    expect(report.verdict).toBe('fail');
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
    ['a reply', () => agent((ctx) => ask(ctx, '/say')), {}, 'pass'],
    ['an agent that hangs without a call', () => agent(() => new Promise(() => {})), { limit: 30 }, 'fail'],
    [
      'an agent that hangs after its reply',
      () => agent((ctx) => ask(ctx, '/say').then(() => new Promise(() => {}))),
      { limit: 250 },
      'fail',
    ],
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
    const attempts = await attemptsOf(target(), settings);
    expect(attempts.map(evidence)).toEqual([{ verdict, ...nothing }]);
  });

  test('a tool that fails, and a call that the budget refused', async () => {
    const report = await runTrials(
      async (env) => {
        env.tools.intercept('save', () => {
          throw Object.assign(Error('disk'), { status: 503 });
        });
        if (env.trial === 1)
          await recorded(
            agent((ctx) => ctx.callTool('save', {})),
            env,
          );
        await recorded(
          agent((ctx) => ask(ctx, '/say')),
          env,
          { budget: { modelCalls: 0 } },
        );
      },
      { trials: 2, retries: 1 },
    );
    expect(report.trials.flatMap(({ attempts }) => attempts.map(evidence))).toEqual([
      { verdict: 'fail', ...nothing },
      { verdict: 'fail', ...nothing },
    ]);
  });
});

/** Gives `body` a count of the observers that any list or set still has, wherever Circuit puts them. */
async function countingObservers(body: (kept: () => number) => Promise<void>) {
  const containers = new Set<Iterable<unknown>>();
  const { push } = Array.prototype;
  const { add } = Set.prototype;
  Array.prototype.push = function (...items: unknown[]) {
    if (items[0] instanceof LiveCalls) add.call(containers, this);
    return push.apply(this, items);
  };
  Set.prototype.add = function (item: unknown) {
    if (item instanceof LiveCalls) add.call(containers, this);
    return add.call(this, item);
  };
  try {
    await body(
      () => [...containers].flatMap((container) => [...container]).filter((item) => item instanceof LiveCalls).length,
    );
  } finally {
    Array.prototype.push = push;
    Set.prototype.add = add;
  }
}

describe('calls and executions stay apart', () => {
  test('an agent that handles a failed call passes, without a failure and without a retry', async () => {
    const attempts = await attemptsOf(agent((ctx) => ask(ctx, '/status/503').catch(() => 'fallback')));
    expect(attempts.map(evidence)).toEqual([{ verdict: 'pass', failure: undefined, unanswered: [[1, 0]] }]);
  });

  test('a later answer does not hide an execution that got none', async () => {
    const report = await runTrials(
      async (env) => {
        await recorded(
          agent((ctx) => ask(ctx, '/status/404')),
          env,
        ).catch(() => {});
        await recorded(
          agent((ctx) => ask(ctx, '/say')),
          env,
        );
      },
      { trials: 1 },
    );
    const { verdict, failure, unansweredCalls, records } = report.trials[0]!.attempts[0]!;
    expect({ verdict, failure, unansweredCalls }).toEqual({
      verdict: 'pass',
      failure: undefined,
      unansweredCalls: [{ executionId: records[0]!.id, calls: 1, replies: 0 }],
    });
  });

  test('a retry starts with no evidence, and the trial has its evidence in its attempts only', async () => {
    let requests = 0;
    const report = await runTrials(
      async (env) => {
        await recorded(
          agent((ctx) => ask(ctx, requests++ ? '/say' : '/status/503')),
          env,
        );
      },
      { trials: 1, retries: 1 },
    );
    expect(report.trials[0]!.attempts.map(evidence)).toEqual([
      { verdict: 'error', ...noReply({ kind: 'rejected', status: 503 }) },
      { verdict: 'pass', ...nothing },
    ]);
    expect(report.trials[0]).not.toHaveProperty('failure');
    expect(report.trials[0]).not.toHaveProperty('unansweredCalls');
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
    const [attempt] = report.trials[0]!.attempts;
    expect(evidence(attempt!)).toEqual({ verdict: 'fail', ...noReply({ kind: 'timeout' }) });
    expect(attempt!.records[0]!.events.map(({ type }) => type)).not.toContain('model.responded');
  });

  test('a trial timeout keeps what the call was doing', async () => {
    const report = await runTrials(
      async (env) =>
        void (await recorded(
          agent((ctx) => ask(ctx, '/hang')),
          env,
        )),
      { trials: 1, timeout: 60 },
    );
    expect(report.trials[0]!.attempts.map(evidence)).toEqual([
      { verdict: 'error', failure: undefined, unanswered: [[1, 0]] },
    ]);
  });

  test('a cancellation from outside keeps what the call was doing, and blames no reply', async () => {
    const cancelled = new AbortController();
    const report = await runTrials(
      async (env) => {
        const hanging = agent((ctx) =>
          ctx.callModel(null, () => {
            setTimeout(() => cancelled.abort(Error('stop')));
            return new Promise(() => {});
          }),
        );
        await runAgent(hanging, { input: null, mode: 'live', signal: cancelled.signal }, env);
      },
      { trials: 1, retries: 1 },
    );
    expect(report.trials[0]!.attempts.map(evidence)).toEqual([
      { verdict: 'error', failure: undefined, unanswered: [[1, 0]] },
    ]);
  });

  test('parallel calls in concurrent trials are counted by their own operations', async () => {
    // Trial n sends n calls at once, and the first one is refused in every second trial.
    const report = await runTrials(
      async (env) => {
        const paths = Array.from({ length: env.trial }, (_, index) =>
          index === 0 && env.trial % 2 === 0 ? '/status/404' : '/say',
        );
        await recorded(
          agent((ctx) => Promise.allSettled(paths.map((path) => ask(ctx, path))).then(() => 'done')),
          env,
        );
      },
      { trials: 6, concurrency: 6 },
    );
    expect(report.trials.map(({ attempts }) => evidence(attempts[0]!))).toEqual(
      [1, 2, 3, 4, 5, 6].map((trial) => ({
        verdict: 'pass',
        failure: undefined,
        unanswered: trial % 2 === 0 ? [[trial, trial - 1]] : undefined,
      })),
    );
    for (const { attempts } of report.trials) {
      const { records, unansweredCalls } = attempts[0]!;
      const { id, events } = records[0]!;
      const operations = (type: string) =>
        new Set(events.flatMap((event) => (event.type === type && 'operationId' in event ? [event.operationId] : [])));
      const [sent, answered] = [operations('model.requested'), operations('model.responded')];
      if (sent.size === answered.size) expect(unansweredCalls).toBeUndefined();
      else expect(unansweredCalls).toEqual([{ executionId: id, calls: sent.size, replies: answered.size }]);
    }
  });

  describe('with a model controller that is used again', () => {
    const connected = () => {
      const shared = createEnvironment();
      let sent = 0;
      shared.model.connect(async (path) => {
        if (path === 'refused' || !sent++) throw Object.assign(Error('busy'), { status: 503 });
        return { result: { type: 'text', text: 'right' } };
      });
      return shared;
    };
    const asking = (path = '') => agent((ctx) => ctx.callModel(path));

    test.each<[string, (env: TrialEnvironment, shared: Environment) => Environment]>([
      ['in the place of its own', (env, { model }) => Object.assign(env, { model })],
      ['in a copy of its environment', (env, { model }) => ({ ...env, model })],
      ['in a copy with both controllers', (env, shared) => ({ ...env, ...shared })],
      ['in an environment of its own', (_, shared) => shared],
    ])('each attempt and trial has its own calls, %s', async (_, environment) => {
      const shared = connected();
      const report = await runTrials(
        async (env) => {
          const given = environment(env, shared);
          await recorded(asking(), Object.assign(given, { records: env.records }) as TrialEnvironment);
        },
        { trials: 3, retries: 1 },
      );
      const attempts = report.trials.flatMap(({ attempts }) => attempts);
      expect(attempts.map(evidence)).toEqual([
        { verdict: 'error', ...noReply({ kind: 'rejected', status: 503 }) },
        ...[1, 2, 3].map(() => ({ verdict: 'pass', ...nothing })),
      ]);
      expect(attempts[0]!.unansweredCalls![0]!.executionId).toBe(attempts[0]!.records[0]!.id);
    });

    test('concurrent trials keep theirs, also when one runs the agent of the other', async () => {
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
      for (const { attempts } of report.trials) {
        const { records, unansweredCalls } = attempts[0]!;
        expect(unansweredCalls).toEqual([{ executionId: records[0]!.id, calls: 1, replies: 0 }]);
      }
      expect(report.trials.map(({ attempts }) => attempts[0]!.records.length)).toEqual([1, 2]);
    });

    test('finished executions are not kept', async () => {
      const shared = connected();
      await runAgent(asking(), { input: null, mode: 'live' }, shared).catch(() => {});
      await countingObservers(async (kept) => {
        const many = async (env?: Environment) => {
          for (let count = 0; count < 50; count++) await runAgent(asking(), { input: null, mode: 'live' }, env);
          return kept();
        };
        const inTrial: number[] = [];
        const alone = await many(shared);
        await runTrials(async (env) => void inTrial.push(await many({ ...env, model: shared.model })), { trials: 1 });
        expect({ alone, inTrial }).toEqual({ alone: 0, inTrial: [0] });
      });
    });
  });

  describe('with an environment of an attempt that has ended', () => {
    /** Each execution sends one call, which is refused or not, and the agent handles that. */
    const asking = (refused: boolean) =>
      agent((ctx) => ask(ctx, refused ? '/status/404' : '/say').catch(() => 'fallback'));
    /** Runs one execution per attempt, all with a copy of the first attempt's environment. */
    async function withCopy(refusals: boolean[], options: TrialOptions, failFirst = false) {
      const ids: string[] = [];
      let copy: TrialEnvironment | undefined;
      const report = await runTrials(async (env) => {
        copy ??= { ...env };
        const { id } = await runAgent(asking(refusals[ids.length]!), { input: null, mode: 'live' }, copy);
        ids.push(id);
        if (failFirst && ids.length === 1) throw new InfrastructureError('down');
      }, options);
      const attempts = report.trials.flatMap(({ attempts }) => attempts);
      const seen = attempts.map(({ verdict, unansweredCalls }) => ({ verdict, unansweredCalls }));
      return { ids, seen, copy: copy!, report };
    }
    const silent = (executionId: string) => [{ executionId, calls: 1, replies: 0 }];

    test('each trial reports its own execution', async () => {
      const both = await withCopy([true, true], { trials: 2 });
      expect(both.seen).toEqual(both.ids.map((id) => ({ verdict: 'pass', unansweredCalls: silent(id) })));
      const second = await withCopy([false, true], { trials: 2 });
      expect(second.seen).toEqual([
        { verdict: 'pass', unansweredCalls: undefined },
        { verdict: 'pass', unansweredCalls: silent(second.ids[1]!) },
      ]);
    });

    test('so does each attempt of a trial', async () => {
      const first = await withCopy([true, false], { trials: 1, retries: 1 }, true);
      expect(first.seen).toEqual([
        { verdict: 'error', unansweredCalls: silent(first.ids[0]!) },
        { verdict: 'pass', unansweredCalls: undefined },
      ]);
      const retry = await withCopy([false, true], { trials: 1, retries: 1 }, true);
      expect(retry.seen).toEqual([
        { verdict: 'error', unansweredCalls: undefined },
        { verdict: 'pass', unansweredCalls: silent(retry.ids[1]!) },
      ]);
    });

    test('a later execution changes no report, and nothing keeps it', async () => {
      await countingObservers(async (kept) => {
        const { copy, report } = await withCopy([true, true], { trials: 2 });
        // The report has what it needs.
        expect(kept()).toBe(0);
        const before = structuredClone(report.trials);
        for (let count = 0; count < 20; count++) await runAgent(asking(true), { input: null, mode: 'live' }, copy);
        expect(kept()).toBe(0);
        expect(report.trials).toEqual(before);
      });
    });

    test('a call that an execution of the ended attempt still sends belongs to no one', async () => {
      // The first trial doesn't wait for its execution, which sends its call while the second one runs.
      let second = () => {};
      const started = new Promise<void>((done) => (second = done));
      let late: Promise<unknown> | undefined;
      const report = await runTrials(
        async (env) => {
          if (env.trial === 1) {
            const waiting = agent((ctx) => started.then(() => ask(ctx, '/status/404')).catch(() => 'late'));
            late = runAgent(waiting, { input: null, mode: 'live' }, env);
            return;
          }
          second();
          expect(await late).toMatchObject({ output: 'late', metrics: { modelCalls: 1 } });
        },
        { trials: 2 },
      );
      expect(report.trials.map(({ attempts }) => evidence(attempts[0]!))).toEqual([
        { verdict: 'pass', ...nothing },
        { verdict: 'pass', ...nothing },
      ]);
    });

    test('a copy goes before the trial that it is used in, as long as its attempt runs', async () => {
      let copy: TrialEnvironment | undefined;
      const ids: string[] = [];
      let finish = () => {};
      const used = new Promise<void>((done) => (finish = done));
      const report = await runTrials(
        async (env) => {
          if (env.trial === 1) {
            copy = { ...env };
            return used;
          }
          ids.push((await runAgent(asking(true), { input: null, mode: 'live' }, copy)).id);
          finish();
        },
        { trials: 2, concurrency: 2 },
      );
      expect(report.trials.map(({ attempts }) => attempts[0]!.unansweredCalls)).toEqual([silent(ids[0]!), undefined]);
    });
  });
});
