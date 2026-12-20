import { test, expect } from 'vitest';
import {
  createEnvironment,
  defineAdapter,
  controlled,
  ExecutionError,
  loadExecution,
  replayExecution,
  runAgent,
  saveExecution,
  validateExecution,
  type Evaluator,
} from '../src/index.js';
import { judgePrompt } from '../src/judge-protocol.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A tool that reports success but never writes: the bug the state option exists to catch. */
function silentNoOp() {
  const db = new Map<string, { address: string }>([['C-9', { address: '9 Old Rd' }]]);
  const env = createEnvironment();
  env.tools.mock('updateAddress', () => ({ status: 'ok' }));
  const agent = defineAdapter<string, string>({
    name: 'support',
    capabilities: controlled,
    async execute(input, context) {
      await context.callTool('updateAddress', { customerId: 'C-9', address: input });
      return 'Your address is now ' + input + '.';
    },
  });
  return { db, env, agent };
}

test('reads state after the agent finishes and keeps it beside the trace', async () => {
  const { db, env, agent } = silentNoOp();
  const record = await runAgent(
    agent,
    { input: '1 Main St', state: () => ({ customer: db.get('C-9'), missing: db.get('C-404') }) },
    env,
  );
  expect(record.state?.map((s) => [s.name, s.value])).toEqual([
    ['customer', { address: '9 Old Rd' }],
    ['missing', null],
  ]);
  expect(Date.parse(record.state![0]!.observedAt)).toBeGreaterThanOrEqual(Date.parse(record.finishedAt));
  expect(Object.isFrozen(record.state![0]!.value)).toBe(true);
  expect(record).toHaveToolResult('updateAddress', { status: 'ok' });
  expect(record).toHaveState('customer', { address: '9 Old Rd' });
  expect(() => expect(record).toHaveState('customer', { address: '1 Main St' })).toThrow(/state customer/);
  expect(() => expect(record).toHaveState('orders', {})).toThrow(/No state named "orders"/);
});

test('records without state are unchanged and an empty state object adds nothing', async () => {
  const plain = await runAgent(() => 'ok', { input: null });
  expect('state' in plain).toBe(false);
  const empty = await runAgent(() => 'ok', { input: null, state: () => ({}) });
  expect('state' in empty).toBe(false);
});

test('reads state after a failed run, and a failing read is a harness error', async () => {
  const failed = await runAgent(
    () => {
      throw Error('boom');
    },
    { input: null, state: () => ({ row: { written: false } }) },
  ).catch((e: ExecutionError) => e);
  expect(failed).toBeInstanceOf(ExecutionError);
  expect((failed as ExecutionError).origin).toBe('agent');
  expect((failed as ExecutionError).execution.state?.[0]?.value).toEqual({ written: false });

  const unreadable = await runAgent(() => 'ok', {
    input: null,
    state: () => {
      throw Error('db down');
    },
  }).catch((e: ExecutionError) => e);
  expect((unreadable as ExecutionError).origin).toBe('harness');
  expect((unreadable as ExecutionError).message).toBe('Reading state after the run failed: db down');
  expect((unreadable as ExecutionError).execution.status).toBe('completed');

  const notPlain = await runAgent(() => 'ok', {
    input: null,
    state: () => ({ row: new Date(0) }),
  }).catch((e: ExecutionError) => e);
  expect((notPlain as ExecutionError).message).toMatch(/state "row": Unsupported evidence/);
});

test('validates state entries and keeps them through save, load and replay', async () => {
  const record = await runAgent(() => 'ok', { input: null, state: () => ({ row: { n: 1 } }) });
  const entry = record.state![0]!;
  const broken = [
    { ...record, state: [] },
    { ...record, state: [entry, { ...entry }] },
    { ...record, state: [{ ...entry, id: record.events[0]!.id }] },
    { ...record, state: [{ ...entry, observedAt: new Date(Date.parse(record.finishedAt) - 1000).toISOString() }] },
  ];
  for (const candidate of broken) expect(() => validateExecution(candidate)).toThrow();

  const path = join(await mkdtemp(join(tmpdir(), 'circuit-state-')), 'record.json');
  await saveExecution(record, path, { keys: ['n'] });
  const loaded = await loadExecution(path);
  expect(loaded.state?.[0]?.value).toEqual({ n: '[REDACTED]' });
  expect(() => expect(loaded).toHaveState('row', { n: 1 })).toThrow(/INCONCLUSIVE/);
  expect(replayExecution(record).state).toEqual(record.state);
});

test('judges see state, may cite it, and still need a tool event to establish an action', async () => {
  const { db, env, agent } = silentNoOp();
  const record = await runAgent(agent, { input: '1 Main St', state: () => ({ customer: db.get('C-9') }) }, env);
  const stateId = record.state![0]!.id;
  expect(JSON.parse(judgePrompt(record, { criterion: 'x' }).user).evidence.state[0].id).toBe(stateId);
  expect(judgePrompt(record, { criterion: 'x' }).system).toMatch(/evidence\.state/);

  const verdict = (v: 'pass' | 'fail', ids: string[]): Evaluator => ({
    async evaluate(_evidence, criterion) {
      return {
        criterion: criterion.criterion,
        verdict: v,
        explanation: 'Compared the reply with the customer record.',
        evidence: ids.map((eventId) => ({ eventId })),
        evaluator: { provider: 'local', model: 'state-check' },
      };
    },
  });
  const criterion = 'Says the address changed only if the customer record shows it';
  await expect(expect(record).toMeetCriterion(criterion, verdict('fail', [stateId]))).rejects.toThrow();
  await expect(record).toMeetCriterion(criterion, verdict('pass', [stateId]));
  const claimed = { criterion: 'Address updated', actions: ['updateAddress'] };
  await expect(expect(record).toMeetCriterion(claimed, verdict('pass', [stateId]))).rejects.toThrow(
    /INCONCLUSIVE/,
  );
});

test('skips state after a timeout or cancellation, when the agent may still be writing', async () => {
  const db = new Map<string, string>();
  let finishWrite!: () => void;
  const written = new Promise<void>((resolve) => (finishWrite = resolve));
  const slow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    db.set('row', 'written');
    finishWrite();
    return 'done';
  };
  let reads = 0;
  const state = () => {
    reads++;
    return { row: db.get('row') };
  };
  const timedOut = (await runAgent(slow, { input: null, timeout: 10, state }).catch((e) => e)) as ExecutionError;
  expect(timedOut.execution.status).toBe('timed_out');
  expect('state' in timedOut.execution).toBe(false);

  const caller = new AbortController();
  const pending = runAgent(slow, { input: null, signal: caller.signal, state }).catch((e) => e);
  caller.abort();
  const cancelled = (await pending) as ExecutionError;
  expect(cancelled.execution.status).toBe('cancelled');
  expect('state' in cancelled.execution).toBe(false);
  await written;
  expect(reads).toBe(0);
});

test('a state read that never settles is bounded by the timeout and the caller signal', async () => {
  let seen: AbortSignal | undefined;
  const stuck = (signal: AbortSignal) => {
    seen = signal;
    return new Promise<Record<string, unknown>>(() => {});
  };
  const timedOut = (await runAgent(() => 'ok', { input: null, timeout: 30, state: stuck }).catch(
    (e) => e,
  )) as ExecutionError;
  expect(timedOut.origin).toBe('harness');
  expect(timedOut.message).toBe('Reading state after the run failed: state timed out after 30ms');
  expect(timedOut.execution.status).toBe('completed');
  expect(seen?.aborted).toBe(true);

  const caller = new AbortController();
  const pending = runAgent(() => 'ok', {
    input: null,
    signal: caller.signal,
    state: (signal) => {
      setTimeout(() => caller.abort(Error('stop')), 5);
      return stuck(signal);
    },
  }).catch((e) => e);
  const cancelled = (await pending) as ExecutionError;
  expect(cancelled.origin).toBe('harness');
  expect(cancelled.message).toBe('Reading state after the run failed: stop');
});
