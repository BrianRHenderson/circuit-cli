import { expect, expectTypeOf, test, vi } from 'vitest';
import { createEnvironment, defineAdapter, defineModelCall, runAgent, type ExecutionContext } from 'circuit-cli/core';

const capabilities = { tools: 'unavailable', models: 'complete', live: true } as const;

test.each(['execute', 'bind'])('%s composition shares the outer trace and writes state', async (method) => {
  const call = vi.fn(() => ({ text: 'yes', usage: { tokens: 3 } }));
  const decision = defineModelCall({ name: 'decision', call, parse: (s) => s === 'yes' });
  for (const mode of ['mock', 'live'] as const) {
    const env = createEnvironment();
    if (mode === 'mock') env.model.respondWithText('no');
    const rows = new Map<string, boolean>();
    const worker = defineAdapter<string, void>({
      name: 'worker',
      capabilities,
      async execute(id, ctx) {
        const verify = method === 'bind' ? decision.bind(ctx) : async (value: string) => decision.execute(value, ctx);
        rows.set(id, await verify(id));
      },
    });
    const result = await runAgent(worker, { input: 'a', mode, state: () => ({ verdict: rows.get('a') }) }, env);
    expect(result.state).toMatchObject([{ name: 'verdict', value: mode === 'live' }]);
    expect(result.metrics.modelCalls).toBe(1);
    expect(call).toHaveBeenCalledTimes(mode === 'live' ? 1 : 0);
    if (mode === 'live') expect(result.metrics.tokens).toBe(3);
  }
});

test('bind preserves input and result types for provider interfaces', () => {
  const verify = defineModelCall({
    name: 'verify',
    prompt: (input: { id: string }) => input.id,
    parse: async (text) => ({ supported: text === 'yes' }),
  });
  type Provider = (request: { id: string }) => Promise<{ supported: boolean }>;
  expectTypeOf(verify.bind).returns.toEqualTypeOf<Provider>();
  expectTypeOf(defineModelCall<string>({ name: 'raw' }).bind).returns.toEqualTypeOf<
    (input: string) => Promise<string>
  >();
  expectTypeOf(verify.bind).returns.not.toExtend<(value: number) => Promise<{ supported: boolean }>>();
  expectTypeOf(verify.bind).returns.not.toExtend<(request: { id: string }) => Promise<string>>();
});

test('shared definition keeps concurrent providers scoped to their own execution', async () => {
  const unit = defineModelCall<string>({
    name: 'unit',
    call: () => {
      throw Error('unexpected live call');
    },
  });
  const worker = defineAdapter<string, string>({
    name: 'worker',
    capabilities,
    async execute(input, ctx) {
      const verify = unit.bind(ctx);
      await Promise.resolve();
      return verify(input);
    },
  });
  await Promise.all(
    ['a', 'b'].map(async (input) => {
      const env = createEnvironment();
      env.model.respondWithText(input);
      const record = await runAgent(worker, { input }, env);
      expect(record.output).toBe(input);
      expect(record.metrics.modelCalls).toBe(1);
      expect(record.events.find((e) => e.type === 'model.requested')).toMatchObject({ input });
    }),
  );
});

function workerFor(execute: (ctx: ExecutionContext) => Promise<unknown>) {
  return defineAdapter({ name: 'worker', capabilities, execute: (_: null, ctx) => execute(ctx) });
}

test('bound live calls use the outer budget, prompt, usage and signal', async () => {
  const client = vi.fn((_prompt: unknown, _signal: AbortSignal) => ({ text: '42', usage: { tokens: 7 } }));
  const unit = defineModelCall({ name: 'unit', prompt: (n: number) => String(n), call: client, parse: Number });
  const worker = workerFor(async (ctx) => {
    const predict = unit.bind(ctx);
    const first = await predict(1);
    return first + (await predict(2));
  });
  const options = { input: null, mode: 'live' as const };
  const success = await runAgent(worker, options);
  expect(success.output).toBe(84);
  expect(success.metrics).toMatchObject({ modelCalls: 2, tokens: 14 });
  expect(client).toHaveBeenCalledWith('1', expect.any(AbortSignal));
  client.mockClear();
  await expect(runAgent(worker, { ...options, budget: { modelCalls: 1 } })).rejects.toMatchObject({
    execution: {
      metrics: { modelCalls: 2, tokens: 7, cost: null },
      events: expect.arrayContaining([
        expect.objectContaining({ type: 'model.responded', usage: expect.objectContaining({ tokens: 7 }) }),
      ]),
    },
  });
  expect(client).toHaveBeenCalledTimes(1);
});

test.each(['tool', 'invalid JSON'])('rejects %s before a write', async (kind) => {
  const env = createEnvironment();
  if (kind === 'tool') env.model.respondWithToolCall('save', {});
  else env.model.respondWithText('{');
  const unit = defineModelCall({ name: 'verify', parse: (text) => JSON.parse(text) });
  const save = vi.fn();
  const worker = workerFor(async (ctx) => save(await unit.bind(ctx)('request')));
  await expect(runAgent(worker, { input: null }, env)).rejects.toThrow(
    kind === 'tool' ? /expected a text reply/ : /JSON/,
  );
  expect(save).not.toHaveBeenCalled();
});

test('timeout aborts the bound provider and skips the state read', async () => {
  const aborted = vi.fn();
  const state = vi.fn(() => ({}));
  const unit = defineModelCall({
    name: 'slow',
    call: (_, signal) =>
      new Promise<string>((resolve) => {
        signal.addEventListener('abort', () => {
          aborted();
          resolve('late');
        });
      }),
  });
  const worker = workerFor((ctx) => unit.bind(ctx)('request'));
  await expect(runAgent(worker, { input: null, mode: 'live', timeout: 30, state })).rejects.toMatchObject({
    execution: { status: 'timed_out' },
  });
  expect(aborted).toHaveBeenCalledOnce();
  expect(state).not.toHaveBeenCalled();
});
