import { test, expect } from 'vitest';
import {
  ConfigurationError,
  EvidenceError,
  ExecutionError,
  InfrastructureError,
  defineAdapter,
  resolveConfig,
  runAgent,
  runTrials,
} from '../src/index.js';
import { classify } from '../src/trials.js';
import { snapshot } from '../src/records.js';

const observing = (execute: Parameters<typeof defineAdapter>[0]['execute']) =>
  defineAdapter({ name: 'observer', capabilities: { tools: 'unavailable', models: 'complete' }, execute });

test('capture hints distinguish negative zero and undefined array items', () => {
  expect(() => snapshot({ a: -0 })).toThrow('$.a: negative zero. Use 0 instead of -0.');
  expect(() => snapshot([undefined])).toThrow('use null, including for array items');
});

// 34-1: an evidence error wrapped by the adapter keeps its diagnostic and is an error, not a fail.
test('a wrapped evidence error is still an evidence error', async () => {
  const agent = observing((_, ctx) => {
    try {
      ctx.observe({ type: 'output', result: { metadata: undefined } });
    } catch (cause) {
      throw new Error('Unable to process response', { cause });
    }
    return 'ok';
  });
  const error = await runAgent(agent, { input: null }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ExecutionError);
  expect(error).toMatchObject({
    origin: 'evidence',
    evidenceError: { code: 'EVIDENCE_SERIALIZATION', path: '$.result.metadata', reason: 'undefined' },
  });
  const report = await runTrials(
    async () => {
      await runAgent(agent, { input: null });
    },
    { trials: 1, retries: 2 },
  );
  expect(report).toMatchObject({ verdict: 'error', errors: 1, failed: 0 });
  expect(report.trials[0]!.attempts).toHaveLength(1);
  expect(report.trials[0]!.evidenceError).toMatchObject({ path: '$.result.metadata' });
});

test('finds evidence errors through nested and cyclic cause chains only', () => {
  let evidence: unknown;
  try {
    snapshot({ a: undefined });
  } catch (error) {
    evidence = error;
  }
  const nested = new Error('outer', { cause: new Error('middle', { cause: evidence }) });
  expect(classify(nested)).toBe('error');
  const cyclic: Error & { cause?: unknown } = new Error('cyclic');
  cyclic.cause = new Error('back', { cause: cyclic });
  expect(classify(cyclic)).toBe('error'); // plain errors are errors; the point is it terminates
  const hostile = new Error('hostile');
  Object.defineProperty(hostile, 'cause', {
    get() {
      throw Error('nope');
    },
  });
  expect(() => classify(hostile)).not.toThrow();
  const assertion = new Error('wrong', { cause: { not: 'an error' } });
  assertion.name = 'AssertionError';
  expect(classify(assertion)).toBe('fail');
});

// 34-2: a model reply that can't be captured stays an evidence fault even if the agent catches it.
test('a swallowed model-response capture error still fails the execution', async () => {
  const agent = defineAdapter({
    name: 'live-model',
    capabilities: { tools: 'unavailable', models: 'complete', live: true },
    async execute(_, ctx) {
      await ctx.callModel('first', async () => ({ result: { type: 'text', text: 'ok' } }));
      try {
        await ctx.callModel('second', async () => ({ result: { type: 'text', text: 'hi', extra: NaN } as never }));
      } catch {
        // the agent recovers and returns a valid answer
      }
      return 'fine';
    },
  });
  const error = await runAgent(agent, { input: null, mode: 'live' }).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ExecutionError);
  const failed = error as ExecutionError;
  expect(failed.origin).toBe('evidence');
  expect(failed.evidenceError).toMatchObject({ path: '$.extra', reason: 'non-finite number' });
  // Evidence captured before the fault is kept.
  expect(failed.execution.events.filter((e) => e.type === 'model.responded')).toHaveLength(1);
  // A trial whose callback catches the execution error is still an error.
  const report = await runTrials(
    async (env) => {
      try {
        await runAgent(agent, { input: null, mode: 'live' }, env);
      } catch (error) {
        env.fault(error);
      }
    },
    { trials: 1 },
  );
  expect(report).toMatchObject({ verdict: 'error', errors: 1 });
});

test('a swallowed observation capture error still fails the execution', async () => {
  const agent = observing((_, ctx) => {
    try {
      ctx.observe({ type: 'output', result: { score: Infinity } });
    } catch {
      // swallowed
    }
    return 'fine';
  });
  await expect(runAgent(agent, { input: null })).rejects.toMatchObject({
    origin: 'evidence',
    evidenceError: { path: '$.result.score' },
  });
});

// 34-3: the first fault stays the primary diagnostic.
test('a caught local budget refusal stays the fault after a capture failure', async () => {
  const caught: unknown[] = [];
  const agent = defineAdapter({
    name: 'limited',
    capabilities: { tools: 'unavailable', models: 'complete', live: true },
    async execute(_, ctx) {
      const reply = async () => ({ result: { type: 'text' as const, text: 'ok' } });
      await ctx.callModel('first', reply);
      try {
        await ctx.callModel('second', reply);
      } catch (error) {
        caught.push(error);
      }
      try {
        ctx.observe({ type: 'output', result: { score: Infinity } });
      } catch (error) {
        caught.push(error);
      }
      return 'fine';
    },
  });
  await expect(runAgent(agent, { input: null, mode: 'live', budget: { modelCalls: 1 } })).rejects.toMatchObject({
    origin: 'budget',
    execution: { status: 'failed', error: { message: 'budget.modelCalls 1 reached.' } },
  });
  expect(caught).toEqual([expect.any(Error), expect.any(EvidenceError)]);
});

test('the first evidence fault is not replaced by a later one', async () => {
  const agent = observing((_, ctx) => {
    for (const result of [{ first: undefined }, { second: NaN }])
      try {
        ctx.observe({ type: 'output', result });
      } catch {
        // swallowed
      }
    throw new Error('later agent failure');
  });
  await expect(runAgent(agent, { input: null })).rejects.toMatchObject({
    origin: 'evidence',
    evidenceError: { path: '$.result.first' },
  });
});

// A2/A7: a test callback catching the execution error can't turn an invalid attempt into a pass.
test('a caught evidence execution error still makes the trial an error, without retries', async () => {
  const agent = observing((_, ctx) => {
    ctx.observe({ type: 'output', result: { bad: undefined } });
    return 'ok';
  });
  let calls = 0;
  const report = await runTrials(
    async (env) => {
      calls++;
      try {
        await runAgent(agent, { input: null }, env);
      } catch (error) {
        env.fault(error); // what the Circuit `run` fixture does for evidence faults
      }
      await runAgent(() => 'second run is fine', { input: null }, env);
    },
    { trials: 2, retries: 2 },
  );
  expect(calls).toBe(2);
  expect(report).toMatchObject({ verdict: 'error', errors: 2, passed: 0 });
  expect(report.trials[0]).toMatchObject({ evidenceError: { path: '$.result.bad' } });
});

test('faults do not leak between retry attempts or concurrent trials', async () => {
  let attempt = 0;
  const report = await runTrials(
    async (env, trial) => {
      if (trial === 1 && attempt++ === 0) {
        env.fault(new InfrastructureError('ignored as secondary'));
        throw new InfrastructureError('flaky');
      }
    },
    { trials: 3, retries: 1, concurrency: 3 },
  );
  expect(report).toMatchObject({ verdict: 'pass', passed: 3 });
  expect(report.trials[0]!.attempts).toHaveLength(2);
});

test('infrastructure retries still work', async () => {
  let attempts = 0;
  const report = await runTrials(
    async () => {
      if (attempts++ === 0) throw new InfrastructureError('flaky');
    },
    { trials: 1, retries: 1 },
  );
  expect(report).toMatchObject({ verdict: 'pass' });
  expect(report.trials[0]!.attempts).toHaveLength(2);
});

// 34-4: invalid caller data is a harness error, not evidence.
test.each([
  ['input', { input: { a: undefined } }, '$.a'],
  ['metadata', { input: null, metadata: { model: undefined } as never }, '$.model'],
  ['history', { input: null, history: [{ role: 'user', content: 'x', extra: NaN }] as never }, '$.0.extra'],
] as const)('invalid caller %s is a harness error', async (_, options, path) => {
  let called = false;
  const error = (await runAgent(() => {
    called = true;
  }, options).catch((e: unknown) => e)) as ExecutionError;
  expect(called).toBe(false);
  expect(error).toBeInstanceOf(ExecutionError);
  expect(error.origin).toBe('harness');
  expect(error.message).not.toMatch(/^Evidence error/);
  expect(error.evidenceError).toMatchObject({ path });
  expect(classify(error)).toBe('error');
});

test('unsupported agent output is evidence', async () => {
  await expect(runAgent(() => ({ x: undefined }), { input: null })).rejects.toMatchObject({ origin: 'evidence' });
});

// 34-5: the first established terminal condition wins.
test('an evidence fault followed by a timeout keeps the evidence fault', async () => {
  const agent = observing(async (_, ctx) => {
    try {
      ctx.observe({ type: 'output', result: { late: undefined } });
    } catch {
      // keep going until the timeout
    }
    await new Promise(() => {});
  });
  const error = (await runAgent(agent, { input: null, timeout: 20 }).catch((e: unknown) => e)) as ExecutionError;
  expect(error.origin).toBe('evidence');
  expect(error.execution.status).toBe('failed');
  expect(error.evidenceError).toMatchObject({ path: '$.result.late' });
  expect(error.message).toContain('timed out');
});

test('a timeout or cancellation before any evidence fault stays the primary condition', async () => {
  const timedOut = (await runAgent(() => new Promise(() => {}), { input: null, timeout: 10 }).catch(
    (e: unknown) => e,
  )) as ExecutionError;
  expect(timedOut).toMatchObject({ origin: 'agent', execution: { status: 'timed_out' } });
  expect(timedOut.evidenceError).toBeUndefined();
  const controller = new AbortController();
  const agent = observing(async (_, ctx) => {
    controller.abort();
    await Promise.resolve();
    try {
      ctx.observe({ type: 'output', result: { late: undefined } });
    } catch {
      // aborted first, so this call is refused before capture
    }
    await new Promise(() => {});
  });
  const cancelled = (await runAgent(agent, { input: null, signal: controller.signal }).catch(
    (e: unknown) => e,
  )) as ExecutionError;
  expect(cancelled).toMatchObject({ origin: 'harness', execution: { status: 'cancelled' } });
  expect(cancelled.evidenceError).toBeUndefined();
});

// 34-6: distinct keys produce distinct paths.
test.each([
  [{ 'user.name': undefined }, '$["user.name"]'],
  [{ user: { name: undefined } }, '$.user.name'],
  [{ '': undefined }, '$[""]'],
  [{ 'a "b"': undefined }, '$["a \\"b\\""]'],
  [{ 'line\nbreak': undefined }, '$["line\\nbreak"]'],
  [{ items: [{ tag: undefined }] }, '$.items.0.tag'],
  [{ _ok$1: undefined }, '$._ok$1'],
])('evidence path for %j is %s', (value, path) => {
  try {
    snapshot({ ...value, sibling: 'private' });
    throw Error('expected failure');
  } catch (error) {
    expect(error).toBeInstanceOf(EvidenceError);
    expect((error as EvidenceError).diagnostic.path).toBe(path);
    expect((error as Error).message).not.toContain('private');
  }
});

// 36-1: a configuration error the test catches still blocks scheduling.
test('a caught configuration error blocks the remaining trials', async () => {
  let started = 0;
  const report = await runTrials(
    async (env) => {
      started++;
      try {
        const error = new ConfigurationError('invalid adapter');
        env.fault(error);
        throw error;
      } catch {
        // swallowed by the test
      }
    },
    { trials: 5 },
  );
  expect(started).toBe(1);
  expect(report).toMatchObject({ verdict: 'error', errors: 5, passed: 0 });
  expect(report.trials.every((t) => t.configurationError)).toBe(true);
});

test('a configuration error recorded after another fault still blocks scheduling', async () => {
  let started = 0;
  const report = await runTrials(
    async (env) => {
      started++;
      env.fault(new EvidenceError('$.x', 'undefined'));
      env.fault(new ConfigurationError('invalid adapter'));
    },
    { trials: 3 },
  );
  expect(started).toBe(1);
  expect(report.trials[0]).toMatchObject({ verdict: 'error', evidenceError: { path: '$.x' } });
  expect(report.trials[0]!.configurationError).toBeUndefined();
  expect(report.trials.slice(1).every((t) => t.configurationError && t.error === 'invalid adapter')).toBe(true);
});

test('concurrent trials that already started finish and clean up after a caught configuration error', async () => {
  let cleaned = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const report = await runTrials(
    async (env, trial) => {
      env.onCleanup(() => {
        cleaned++;
      });
      if (trial === 1) {
        try {
          const error = new ConfigurationError('invalid adapter');
          env.fault(error);
          throw error;
        } catch {
          release();
        }
      } else await gate;
    },
    { trials: 6, concurrency: 2 },
  );
  expect(cleaned).toBe(2);
  expect(report.trials).toHaveLength(6);
  expect(report.trials[1]).toMatchObject({ verdict: 'pass' });
  expect(report.trials.filter((t) => t.configurationError)).toHaveLength(5);
});

// 36-3: allowLive: false in live mode is a configuration error.
test('disabled live execution is a configuration error', () => {
  expect(() => resolveConfig({ allowLive: false }, { mode: 'live' })).toThrow(ConfigurationError);
  expect(() => resolveConfig({ allowLive: false }, { mode: 'mock' })).not.toThrow();
});
