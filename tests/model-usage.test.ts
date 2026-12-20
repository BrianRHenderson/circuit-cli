import { runTrials } from '../src/trials.js';
import { terminal } from '../src/report.js';
import { expect, test } from 'vitest';
import { createEnvironment, defineAdapter, defineModelCall, runAgent, validateExecution } from 'circuit-cli/core';

const usage = { tokens: 7, cost: 0.03, source: 'provider' as const };
const capabilities = { models: 'complete', tools: 'unavailable', live: true } as const;

test('a blocked request counts as an attempt without erasing a completed call', async () => {
  const worker = defineAdapter({
    name: 'two requests',
    capabilities,
    async execute(_: null, ctx) {
      await ctx.callModel('one');
      await ctx.callModel('two');
    },
  });
  const env = createEnvironment();
  env.model.respondWithText('first', usage);
  const error = await runAgent(worker, { input: null, budget: { modelCalls: 1 } }, env).catch((e) => e);
  const record = validateExecution(error.execution);
  expect(record.metrics).toMatchObject({ modelCalls: 2, tokens: 7, cost: 0.03 });
  expect(record.events).toContainEqual(expect.objectContaining({ type: 'model.failed', dispatched: false }));
  expect(record.coverage.usage).toBe('complete');

  // A legacy record cannot establish whether its failed request reached the provider.
  const legacy = JSON.parse(JSON.stringify(record));
  delete legacy.events.find((event: { type: string }) => event.type === 'model.failed').dispatched;
  expect(() => validateExecution(legacy)).toThrow(/metrics/);
  legacy.metrics.tokens = legacy.metrics.cost = null;
  legacy.coverage.usage = 'unavailable';
  expect(validateExecution(legacy).metrics.tokens).toBeNull();
});

test('an unmetered response or provider failure keeps totals unknown', async () => {
  for (const fail of [false, true]) {
    const worker = defineAdapter({
      name: 'incomplete',
      capabilities,
      async execute(_: null, ctx) {
        await ctx.callModel('one', async () => ({ result: { type: 'text', text: 'first' }, usage }));
        await ctx.callModel('two', async () => {
          if (fail) throw Error('offline');
          return { result: { type: 'text', text: 'second' } };
        });
      },
    });
    const result = await runAgent(worker, { input: null, mode: 'live' }).catch((e) => e.execution);
    expect(result.status).toBe(fail ? 'failed' : 'completed');
    expect(result.metrics).toMatchObject({ tokens: null, cost: null });
    const report = await runTrials(
      ({ records }) => {
        records.push(result);
      },
      { trials: 1 },
    );
    expect(report.metrics).toMatchObject({
      tokens: null,
      cost: null,
      averageCost: null,
      partialTokens: 7,
      partialCost: 0.03,
    });
    const text = terminal(
      {
        version: 1,
        errors: [],
        exitCode: 0,
        cases: [
          {
            id: 'usage',
            name: 'usage',
            location: 'usage.ts',
            verdict: 'pass',
            message: '',
            report: { ...report, testId: 'usage', fixtureHash: null, configHash: 'x' },
          },
        ],
      },
      { verbose: true },
    );
    expect(text).toContain('tokens 7 (partial), cost 0.03 (partial), average ?');
  }
});

test('scripted usage reaches a standalone parser and missing usage is empty', async () => {
  const unit = defineModelCall({ name: 'parse', parse: (text, { usage }) => ({ text, usage }) });
  const env = createEnvironment();
  env.model.respondWithText('first', usage).respondWithText('second');
  expect((await runAgent(unit, { input: null }, env)).output).toEqual({ text: 'first', usage });
  expect((await runAgent(unit, { input: null }, env)).output).toEqual({ text: 'second', usage: {} });
});

test('concurrent bound calls get their own normalized usage', async () => {
  const unit = defineModelCall({
    name: 'parse',
    async call(input) {
      if (input === 1) await new Promise((resolve) => setTimeout(resolve, 10));
      return { text: String(input), usage: { tokens: Number(input) } };
    },
    async parse(text, meta) {
      await Promise.resolve();
      return { text, total_tokens: meta.usage.tokens };
    },
  });
  const worker = defineAdapter({
    name: 'parallel',
    capabilities,
    execute(_: null, ctx) {
      return Promise.all([1, 2].map(unit.bind(ctx)));
    },
  });
  const record = await runAgent(worker, { input: null, mode: 'live' });
  expect(record.output).toEqual([
    { text: '1', total_tokens: 1 },
    { text: '2', total_tokens: 2 },
  ]);
  expect(record.metrics.tokens).toBe(3);
});

test('JSON.parse remains a valid parser', async () => {
  const env = createEnvironment();
  env.model.respondWithText('{"ok":true}');
  const unit = defineModelCall({ name: 'json', parse: JSON.parse });
  expect((await runAgent(unit, { input: null }, env)).output).toEqual({ ok: true });
});
