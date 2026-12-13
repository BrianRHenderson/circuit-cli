import {
  test,
  expect,
  defineAdapter,
  runAgent,
  createEnvironment,
  validateExecution,
  ExecutionError,
  InconclusiveError,
  findingsFor,
  defineMatcher,
  snapshot,
  saveExecution,
  loadExecution,
  replay,
  redact,
  safeEvidence,
} from '../src/index.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('rejects evidence that JSON would change, without invoking accessors', async () => {
  let accessed = false;
  const getter = {
    get value() {
      accessed = true;
      return 1;
    },
  };
  for (const input of [
    undefined,
    -0,
    [undefined],
    { a: undefined },
    new Array(2),
    Object.assign([1], { x: 3 }),
    Object.defineProperty({}, 'hidden', { value: 1 }),
    { [Symbol()]: 4 },
    getter,
    new (class Foo {
      value = 1;
    })(),
    new Proxy({}, {}),
  ]) {
    try {
      await runAgent(() => 1, { input });
      throw Error('accepted invalid input');
    } catch (error) {
      expect(error).toBeInstanceOf(ExecutionError);
      const record = (error as ExecutionError).execution;
      expect(record.inputAvailable).toBe(false);
      expect(validateExecution(JSON.parse(JSON.stringify(record)))).toEqual(record);
    }
  }
  expect(accessed).toBe(false);
  const empty = await runAgent(() => undefined, { input: null });
  expect(empty.outputAvailable).toBe(false);
  expect(empty.coverage.output).toBe('unavailable');
  await expect(runAgent(() => ({ x: undefined }), { input: 1 })).rejects.toMatchObject({
    execution: { status: 'failed', outputAvailable: false },
  });
  await expect(runAgent(() => 0, null as never)).rejects.toMatchObject({ execution: { status: 'failed' } });
});

const parallel = defineAdapter<string, string>({
  name: 'parallel',
  capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true },
  async execute(input, ctx) {
    const parent = ctx.observe({ type: 'message', message: { role: 'user', content: input } });
    await Promise.all([ctx.callTool('slow', { id: 1 }, parent), ctx.callTool('fast', { id: 2 }, parent)]);
    ctx.observe({ type: 'memory.write', name: 'id', result: 1 });
    await ctx.callModel(input);
    return input;
  },
});
async function capture() {
  const env = createEnvironment();
  env.tools.mock('slow', 1).delay(10);
  env.tools.mock('fast', 2);
  env.model.respondWithText('ok', { tokens: 42, cost: 0.01, source: 'estimate', pricing: 'test schedule' });
  return runAgent(parallel, { input: 'test', turnId: 'turn-1' }, env);
}
test('uses request order unless completion is explicit and keeps related IDs', async () => {
  const run = await capture();
  expect(run).toHaveCalledToolsInOrder(['slow', 'fast']);
  expect(run).toHaveCalledToolsInOrder(['fast', 'slow'], 'completion');
  expect(run).not.toHaveCalledToolsInOrder(['slow', 'fast'], 'completion');
  expect(run.events.every((e) => e.turnId === 'turn-1')).toBe(true);
  expect(run.events[2]?.parentId).toBe(run.events[1]?.id);
  expect(run).toHaveStepsAtMost(1);
  expect(run).toHaveTotalTokensAtMost(42);
  expect(run).toHaveToolCallsAtMost(2);
  expect(run).toHaveCostAtMost(0.01);
  expect(run).not.toHaveCostAtMost(0.001);
  expect(findingsFor(run)).toHaveLength(8);
  const unknown = await runAgent(() => 0, { input: null });
  expect(() => expect(unknown).not.toHaveCostAtMost(0)).toThrow(InconclusiveError);
  expect(() => expect(unknown).toHaveStepsAtMost(1)).toThrow(InconclusiveError);
  expect(findingsFor(unknown)[0]?.verdict).toBe('inconclusive');
});
declare module 'vitest' {
  interface Assertion<T = any> {
    toObserveCount(n: number): Promise<void>;
  }
}
defineMatcher('toObserveCount', {
  requires: ['tools'],
  async check(record, n: number) {
    return {
      pass: record.metrics.toolCalls === n,
      actual: record.metrics.toolCalls,
      expected: n,
      explanation: 'count',
      evidenceIds: [record.events[2]!.id],
    };
  },
});
test('collects async custom matcher results, diffs, negation and telemetry requirements', async () => {
  const run = await capture();
  await expect(run).not.toObserveCount(3);
  expect(findingsFor(run)[0]).toMatchObject({
    verdict: 'pass',
    expected: 3,
    actual: 2,
    evidenceIds: [run.events[2]!.id],
  });
  await expect(expect(run).toObserveCount(3)).rejects.toThrow('count');
  const plain = await runAgent(() => true, { input: null });
  expect(() => expect(plain).toObserveCount(0)).toThrow(InconclusiveError);
});
test('cancels hanging tools and preserves the final trace', async () => {
  const env = createEnvironment(),
    cancel = new AbortController();
  env.tools.mock('slow', () => new Promise(() => {}));
  env.tools.mock('fast', true);
  const work = runAgent(parallel, { input: 'wait', signal: cancel.signal }, env);
  await new Promise((r) => setTimeout(r, 5));
  cancel.abort('stopped');
  await expect(work).rejects.toMatchObject({
    execution: {
      status: 'cancelled',
      events: expect.arrayContaining([expect.objectContaining({ type: 'tool.cancelled' })]),
    },
  });
});
test('rejects invalid metadata, tampering, references, event payloads, and versions', async () => {
  const execution = await capture();
  for (const mutate of [
    (r: any) => (r.schemaVersion = 1),
    (r: any) => (r.status = 'bad'),
    (r: any) => (r.provenance.framework = null),
    (r: any) => (r.provenance.source = 'live'),
    (r: any) => (r.metrics.tokens = 0),
    (r: any) => (r.coverage.models = 'partial'),
    (r: any) => (r.events[2].id = r.events[0].id),
    (r: any) => (r.events[2].parentId = 'future'),
    (r: any) => (r.events[3].operationId = 'other'),
    (r: any) => (r.events[2].type = 'agent.unknown'),
    (r: any) => delete r.events[2].input,
    (r: any) => (r.events[2].sequence = 1),
    (r: any) => (r.startedAt = 'tomorrow'),
    (r: any) => (r.events[2].timestamp = '2000-01-01T00:00:00.000Z'),
    (r: any) => (r.events[2].extra = 1),
    (r: any) => (r.output = 'forged'),
  ]) {
    const raw = structuredClone(execution);
    mutate(raw);
    expect(() => validateExecution(raw)).toThrow();
  }
});
test('writes once, redacts sensitive evidence and replays without invoking the agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'circuit-artifacts-')),
    path = join(dir, 'trial.jsonl');
  let calls = 0;
  try {
    const run = await runAgent(
      () => {
        calls++;
        return {
          privateNote: 'sensitive',
          access_token: 'sensitive',
          text: 'Bearer sensitive',
          more: 'password=sensitive',
        };
      },
      { input: 'hello' },
    );
    await saveExecution(run, path, { keys: ['privateNote'] });
    await expect(saveExecution(run, path)).rejects.toThrow('EEXIST');
    expect(await readFile(path, 'utf8')).not.toContain('sensitive');
    const record = await loadExecution(path);
    await replay(record, (r) => {
      expect(r.mode).toBe('replay');
      expect(r.provenance.replayOf).toBe(run.id);
      expect(Object.isFrozen(r.output)).toBe(true);
    });
    expect(calls).toBe(1);
    expect(record.mode).toBe('mock');
    expect(redact({ stack: 'Error: hidden text' }, { secrets: ['hidden'] })).toEqual({
      stack: 'Error: [REDACTED] text',
    });
    await writeFile(path, '{bad');
    await expect(loadExecution(path)).rejects.toThrow('record 1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
