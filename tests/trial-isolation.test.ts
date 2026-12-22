import { expect, test } from 'vitest';
import { createEnvironment, defineAdapter, runAgent, runTrials, type ExecutionContext } from '../src/index.js';

const capabilities = { tools: 'complete', models: 'complete' } as const;

test('an agent that changes its input does not affect later trials or the caller', async () => {
  const input = { items: ['a'], nested: { count: 0 } };
  const seen: unknown[] = [];
  const report = await runTrials(async (env) => {
    const record = await runAgent(
      async (value: typeof input) => {
        seen.push(structuredClone(value));
        value.items.push('b');
        value.nested.count++;
        return value;
      },
      { input },
      env,
    );
    expect(record.input).toEqual({ items: ['a'], nested: { count: 0 } });
    expect(record.output).toEqual({ items: ['a', 'b'], nested: { count: 1 } });
  }, { trials: 2 });
  expect(report.verdict).toBe('pass');
  expect(seen).toEqual([input, input]);
  expect(input).toEqual({ items: ['a'], nested: { count: 0 } });
});

const search = defineAdapter({
  name: 'search-agent',
  capabilities,
  async execute(_: null, { callTool }: ExecutionContext) {
    const totals: number[] = [];
    for (let i = 0; i < 2; i++) {
      const result = await callTool<{ hits: string[] }>('search', {});
      result.hits.push('changed');
      totals.push(result.hits.length);
    }
    return totals;
  },
});

test('an agent that changes a mocked result does not affect later calls', async () => {
  const value = { hits: ['a'] };
  const env = createEnvironment();
  env.tools.mock('search', value);
  expect((await runAgent(search, { input: null }, env)).output).toEqual([2, 2]);

  const queued = createEnvironment();
  queued.tools.mock('search').resolveOnce(value).resolveOnce(value);
  expect((await runAgent(search, { input: null }, queued)).output).toEqual([2, 2]);
  expect(value).toEqual({ hits: ['a'] });
});

test('a mock function decides for itself whether calls share a value', async () => {
  const shared = { hits: ['a'] };
  const env = createEnvironment();
  env.tools.mock('search', () => shared);
  expect((await runAgent(search, { input: null }, env)).output).toEqual([2, 3]);
});

test('a mocked value that is not plain JSON is still reported with its path', async () => {
  const env = createEnvironment();
  env.tools.mock('search', { hits: ['a'], at: new Date(0) });
  await expect(runAgent(search, { input: null }, env)).rejects.toThrow('$.result.at');
});
