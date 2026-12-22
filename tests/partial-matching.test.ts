import { describe, expect as vitestExpect, test } from 'vitest';
import { createEnvironment, dataset, defineAdapter, expect, findingsFor, runAgent, type Execution } from '../src/index.js';
import { describeExpected } from '../src/asymmetric.js';

const saver = defineAdapter({
  name: 'saver',
  capabilities: { tools: 'complete', models: 'complete' },
  execute: (_: null, { callTool }) => callTool('save', { id: 'c1a7', tags: ['new', 'paid'], total: 12.5 }),
});
async function saved(): Promise<Execution> {
  const env = createEnvironment();
  env.tools.mock('save', { ok: true, savedAt: '2026-12-22' });
  return runAgent(saver, { input: null }, env);
}
const lastFinding = (record: Execution) => findingsFor(record).at(-1)!;

describe('Vitest matchers inside expected values', () => {
  test('match in tool arguments and results', async () => {
    const record = await saved();
    expect(record).toHaveCalledToolWith('save', { id: vitestExpect.any(String) });
    expect(record).toHaveCalledToolWith('save', { tags: vitestExpect.arrayContaining(['paid']) });
    expect(record).toHaveCalledToolWith('save', { tags: ['new', vitestExpect.stringMatching(/^p/)] });
    expect(record).toHaveCalledToolWith('save', vitestExpect.objectContaining({ total: vitestExpect.closeTo(12.5) }));
    expect(record).toHaveToolResult('save', { savedAt: vitestExpect.stringContaining('2026') });
  });

  test('fail when the value differs or the key is missing', async () => {
    const record = await saved();
    expect(record).not.toHaveCalledToolWith('save', { id: vitestExpect.any(Number) });
    expect(record).not.toHaveCalledToolWith('save', { missing: vitestExpect.anything() });
  });

  test('match in toHaveState, inside an object or as the whole value', async () => {
    const record = await runAgent((n: number) => n, { input: 1, state: () => ({ order: { id: 'c1a7' } }) });
    expect(record).toHaveState('order', { id: vitestExpect.any(String) });
    expect(record).toHaveState('order', vitestExpect.objectContaining({ id: 'c1a7' }));
    expect(record).not.toHaveState('order', { id: vitestExpect.any(Number) });
    expect(record).not.toHaveState('order', vitestExpect.any(String));
  });

  test('are stored in the finding as text', async () => {
    const record = await saved();
    vitestExpect(() =>
      expect(record).toHaveCalledToolWith('save', { id: vitestExpect.any(Number), total: 12.5 }),
    ).toThrow('Any<Number>');
    vitestExpect(lastFinding(record)).toMatchObject({
      verdict: 'fail',
      expected: { id: 'Any<Number>', total: 12.5 },
    });
    expect(record).toHaveCalledToolWith('save', vitestExpect.objectContaining({ id: 'c1a7' }));
    vitestExpect(lastFinding(record).expected).toBe('ObjectContaining {"id": "c1a7"}');
  });

  test('leave other expected values alone, including ones evidence refuses', async () => {
    const plain = { a: [1, { b: null }] };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    vitestExpect(describeExpected(plain, String)).toBe(plain);
    vitestExpect(describeExpected(cycle, String)).toBe(cycle);
    const record = await saved();
    vitestExpect(() => expect(record).toHaveCalledToolWith('save', { id: undefined })).toThrow('$.expected.id');
  });
});

describe('JSON Schema formats', () => {
  const schema = {
    type: 'object',
    properties: { email: { type: 'string', format: 'email' }, at: { type: 'string', format: 'date-time' } },
  };
  test('are checked by toMatchSchema', () => {
    expect({ email: 'ada@example.com', at: '2026-12-22T05:00:00Z' }).toMatchSchema(schema);
    vitestExpect(() => expect({ email: 'ada' }).toMatchSchema(schema)).toThrow('must match format "email"');
  });
  test('are checked in datasets', () => {
    vitestExpect(dataset([{ id: 'a', email: 'ada@example.com' }], schema)).toHaveLength(1);
    vitestExpect(() => dataset([{ id: 'a', email: 'ada' }], schema)).toThrow('must match format "email"');
  });
  test('an unknown format is still an error', () => {
    vitestExpect(() => expect('x').toMatchSchema({ type: 'string', format: 'emial' })).toThrow('unknown format');
  });
});
