// The parts of `runAgent`, each on its own. tests/core.test.ts and tests/harness-faults.test.ts cover them together.
import { describe, expect, test } from 'vitest';
import { BudgetError, BudgetLedger } from '../src/budget-ledger.js';
import { createEnvironment } from '../src/controllers.js';
import type { CallScope } from '../src/execution/calls.js';
import { explainFailure, type FailureContext } from '../src/execution/failure.js';
import { Faults } from '../src/execution/faults.js';
import { ModelCalls } from '../src/execution/model-calls.js';
import { buildExecution } from '../src/execution/record.js';
import { EventRecorder } from '../src/execution/recorder.js';
import { callTool } from '../src/execution/tool-call.js';
import { OutageDetector } from '../src/outages.js';
import { snapshot, unknownMetadata, type EvidenceError } from '../src/records.js';

function setup() {
  const controller = new AbortController();
  const faults = new Faults(controller.signal);
  const recorder = new EventRecorder('run', new Date().toISOString(), faults);
  const scope: CallScope = { env: createEnvironment(), signal: controller.signal, recorder, faults, mode: 'mock' };
  const outages = new OutageDetector();
  return { controller, faults, recorder, scope, outages, models: new ModelCalls(scope, outages) };
}
/** The error of a value that isn't plain JSON. */
function evidenceError() {
  try {
    snapshot(() => {});
  } catch (error) {
    return error as EvidenceError;
  }
  throw Error('unreachable');
}

describe('Faults', () => {
  test('keeps the first fault, and knows whether it came before the abort', () => {
    const early = setup();
    early.faults.add(Error('first'), 'harness');
    early.controller.abort();
    early.faults.add(Error('second'));
    expect(early.faults.primary).toMatchObject({ error: { message: 'first' }, origin: 'harness' });

    const late = setup();
    late.controller.abort();
    late.faults.add(Error('late'));
    expect(late.faults.first?.error.message).toBe('late');
    expect(late.faults.primary).toBeUndefined();
  });

  test('only evidence errors and budget stops become faults by themselves', () => {
    const { faults } = setup();
    faults.captureFailed(Error('plain'));
    expect(() => faults.budgetStop(Error('plain'))).toThrow('plain');
    expect(faults.first).toBeUndefined();
    faults.captureFailed(Error('wrapped', { cause: evidenceError() }));
    expect(faults.first?.origin).toBe('evidence');
  });
});

describe('EventRecorder', () => {
  test('numbers events and defaults to the root as parent', () => {
    const { recorder } = setup();
    recorder.root = recorder.record({ type: 'agent.started', input: null });
    recorder.record({ type: 'output', result: 1 });
    expect(recorder.events.map((e) => [e.sequence, e.parentId])).toEqual([
      [1, null],
      [2, recorder.root],
    ]);
  });

  test('an event that cannot be recorded is a fault, and none is taken after the end', () => {
    const { recorder, faults } = setup();
    expect(() => recorder.record({ type: 'output', result: () => {} })).toThrow();
    expect(faults.first?.origin).toBe('evidence');
    expect(() => recorder.record({ type: 'output', result: 1 }, 'nobody')).toThrow('Unknown event parent');
    recorder.close();
    expect(() => recorder.record({ type: 'output', result: 1 })).toThrow('Execution has ended.');
    expect(recorder.events).toEqual([]);
  });

  test('ends only the calls that are still open', () => {
    const { recorder } = setup();
    const ended: string[] = [];
    recorder.begin('a', () => ended.push('a'));
    recorder.begin('b', () => ended.push('b'));
    recorder.finish('a');
    expect(recorder.unfinished).toBe(true);
    recorder.endUnfinished(Error('over'));
    expect(ended).toEqual(['b']);
    expect(recorder.unfinished).toBe(false);
  });
});

describe('callTool', () => {
  const types = ({ recorder }: ReturnType<typeof setup>) => recorder.events.map((e) => e.type);

  test('records a call from request to result', async () => {
    const parts = setup();
    parts.scope.env.tools.mock('read', { ok: true });
    expect(await callTool(parts.scope, 'read', { n: 1 })).toEqual({ ok: true });
    expect(types(parts)).toEqual(['tool.requested', 'tool.started', 'tool.succeeded']);
    expect(parts.recorder.unfinished).toBe(false);
  });

  test('records a blocked and a failed call, and passes the error on', async () => {
    const parts = setup();
    parts.scope.env.tools.mock('read').reject(Error('broken'));
    await expect(callTool(parts.scope, 'unknown', {})).rejects.toThrow('unknown');
    await expect(callTool(parts.scope, 'read', {})).rejects.toThrow('broken');
    expect(types(parts)).toEqual(['tool.requested', 'tool.blocked', 'tool.requested', 'tool.started', 'tool.failed']);
    expect(parts.faults.first).toBeUndefined();
  });

  test('a call that the abort interrupts is cancelled, unless the execution has already recorded its end', async () => {
    const parts = setup();
    parts.scope.env.tools.mock('slow', 1).delay(5000);
    const call = callTool(parts.scope, 'slow', {});
    parts.controller.abort(Error('stop'));
    await expect(call).rejects.toThrow('stop');
    expect(types(parts).at(-1)).toBe('tool.cancelled');

    const ended = setup();
    ended.scope.env.tools.mock('slow', 1).delay(5000);
    const late = callTool(ended.scope, 'slow', {});
    ended.recorder.endUnfinished(Error('over'));
    ended.recorder.close();
    ended.controller.abort(Error('stop'));
    await expect(late).rejects.toThrow('stop');
    expect(types(ended)).toEqual(['tool.requested', 'tool.started', 'tool.cancelled']);
  });
});

describe('ModelCalls', () => {
  test('records a call, charges it and passes its usage on', async () => {
    const { models, scope, recorder } = setup();
    const ledger = new BudgetLedger({ cost: 1 });
    models.ledgers.push(ledger);
    scope.env.model.respondWithText('hi', { cost: 0.75, source: 'provider' });
    scope.env.model.respondWithText('again', { cost: 0.75, source: 'provider' });
    const costs: unknown[] = [];
    await models.call('p', undefined, (usage) => costs.push(usage.cost));
    expect(costs).toEqual([0.75]);
    expect(models.lastEventId).toBe(recorder.events.at(-1)!.id);
    await expect(models.call('p')).rejects.toBeInstanceOf(BudgetError);
    expect(scope.faults.first?.origin).toBe('budget');
    expect(recorder.unfinished).toBe(false);
  });

  test('a failed call that reports its cost keeps its own error, and the limit waits', async () => {
    const { models, scope, recorder } = setup();
    scope.mode = 'live';
    models.ledgers.push(new BudgetLedger({ cost: 0.5 }));
    const reply = { result: { type: 'nonsense' }, usage: { cost: 1, source: 'provider' } } as never;
    await expect(models.call('p', async () => reply)).rejects.toThrow('Invalid');
    expect(models.overrun).toBeInstanceOf(BudgetError);
    expect(scope.faults.first).toBeUndefined();
    expect(recorder.events.map((e) => e.type)).toEqual(['model.requested', 'model.failed']);
  });

  test('a call that the run budget refuses was never dispatched', async () => {
    const { models, scope, recorder } = setup();
    scope.env.runBudget = { start: () => Promise.reject(Error('spent')), charge: async () => {} };
    await expect(models.call('p')).rejects.toThrow('spent');
    expect(recorder.events.at(-1)).toMatchObject({ type: 'model.failed', dispatched: false });
    expect(scope.faults.first?.origin).toBe('harness');
  });
});

describe('explainFailure', () => {
  const explain = (thrown: unknown, context: Partial<FailureContext> = {}, faults = setup().faults) =>
    explainFailure(thrown, {
      faults,
      phase: 'executing',
      timedOut: false,
      aborted: false,
      outages: new OutageDetector(),
      ...context,
    });

  test.each<[string, unknown, Partial<FailureContext>, object]>([
    ['the agent threw', Error('x'), {}, { status: 'failed', origin: 'agent', prefix: 'Agent failed: ' }],
    [
      'an outage',
      Object.assign(Error('x'), { code: 'ECONNREFUSED' }),
      {},
      { status: 'failed', origin: 'infrastructure' },
    ],
    ['the adapter calls it an outage', Error('x'), { isInfrastructure: () => true }, { origin: 'infrastructure' }],
    [
      'that rule is not asked about a result',
      Error('x'),
      { phase: 'returned', isInfrastructure: () => true },
      { origin: 'agent' },
    ],
    ['a timeout', Error('x'), { timedOut: true, aborted: true }, { status: 'timed_out', origin: 'agent' }],
    ['a cancellation', Error('x'), { aborted: true }, { status: 'cancelled', origin: 'harness' }],
    ['bad options', Error('x'), { phase: 'ready' }, { origin: 'harness', prefix: 'Agent failed: ' }],
    [
      'an input that is not JSON',
      evidenceError(),
      { phase: 'ready' },
      { origin: 'harness', prefix: 'Invalid run options: ' },
    ],
    [
      'a result that is not JSON',
      evidenceError(),
      { phase: 'returned' },
      { origin: 'evidence', prefix: 'Evidence error: ' },
    ],
  ])('%s', (_name, thrown, context, expected) => {
    expect(explain(thrown, context)).toMatchObject(expected);
  });

  test('a fault from before a timeout stays the reason, and one from after it does not', () => {
    const before = setup();
    before.faults.add(Error('capture'), 'evidence');
    before.controller.abort();
    const timeout = { timedOut: true, aborted: true };
    expect(explain(Error('late'), timeout, before.faults)).toMatchObject({
      status: 'failed',
      origin: 'evidence',
      error: { message: 'capture (the execution then timed out)' },
    });
    const after = setup();
    after.controller.abort();
    after.faults.add(Error('capture'), 'evidence');
    expect(explain(Error('timeout'), timeout, after.faults)).toMatchObject({
      status: 'timed_out',
      error: { message: 'timeout' },
    });
  });
});

test('buildExecution keeps an output only for a completed run, and says when there was no input', () => {
  const startedAt = new Date(Date.now() - 1000).toISOString();
  const { recorder } = setup();
  const build = (parts: object) =>
    buildExecution({
      id: 'run',
      testId: 't',
      trialId: 'x',
      trial: 1,
      turnId: null,
      mode: 'mock',
      status: 'completed',
      startedAt,
      finishedAt: new Date(Date.now() + 1000).toISOString(),
      durationMs: 1,
      events: recorder.events,
      adapter: 'a',
      capabilities: { tools: 'complete', models: 'unavailable' },
      metadata: unknownMetadata,
      ...parts,
    });
  recorder.root = recorder.record({ type: 'agent.started', input: 1 });
  recorder.record({ type: 'agent.completed', result: 'done' });
  expect(build({ input: { value: 1 }, output: 'done' })).toMatchObject({
    input: 1,
    output: 'done',
    coverage: { output: 'complete', memory: 'unavailable' },
    metrics: { toolCalls: 0, modelCalls: null },
  });
  const failing = setup().recorder;
  const error = { name: 'Error', message: 'bad' };
  failing.record({ type: 'agent.failed', error });
  const failed = build({ status: 'failed', events: failing.events, output: 'half', error });
  expect(failed).toMatchObject({ inputAvailable: false, outputAvailable: false });
  expect(failed).not.toHaveProperty('output');
});
