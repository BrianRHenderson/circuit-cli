import { describe, expect, test } from 'vitest';
import { judgePrompt } from '../src/judge-protocol.js';
import { evaluate, ollamaEvaluator, openAIEvaluator, runAgent, type Evaluator, type Execution } from '../src/index.js';
import { createEnvironment, defineAdapter, type ExecutionContext } from '../src/index.js';

async function toolRun() {
  const env = createEnvironment();
  env.tools.mock('getOrder', { status: 'shipped' });
  const agent = defineAdapter({
    name: 'orders',
    capabilities: { tools: 'complete', models: 'unavailable' },
    async execute(_: string, context: ExecutionContext) {
      await context.callTool('getOrder', { id: 7 });
      return 'It has shipped.';
    },
  });
  return runAgent(agent, { input: 'Where is order 7?', state: () => ({ order: { id: 7 } }) }, env);
}
const reply = (value: object) => JSON.stringify({ explanation: 'Checked.', ids: ['e1'], verdict: 'pass', ...value });

describe('what a judge sees', () => {
  test('short IDs only, with links between events', async () => {
    const record = await toolRun();
    const { user } = judgePrompt(record, { criterion: 'x' });
    const { evidence } = JSON.parse(user);
    expect(evidence.events.map((e: { id: string; type: string; parentId?: string }) => [e.id, e.type, e.parentId])).toEqual([
      ['e1', 'agent.started', undefined],
      ['e2', 'tool.requested', 'e1'],
      ['e3', 'tool.started', 'e2'],
      ['e4', 'tool.succeeded', 'e3'],
      ['e5', 'agent.completed', 'e1'],
    ]);
    expect(evidence.events[3]).toEqual({ id: 'e4', parentId: 'e3', type: 'tool.succeeded', name: 'getOrder', result: { status: 'shipped' } });
    expect(evidence.state).toEqual([expect.objectContaining({ id: 's1', name: 'order', value: { id: 7 } })]);
    expect(evidence).toMatchObject({
      status: 'completed',
      input: 'Where is order 7?',
      output: 'It has shipped.',
      coverage: { tools: 'complete' },
      metrics: { toolCalls: 1 },
    });
    // No record, trial, run or operation ID, which a judge could cite by mistake.
    expect(user).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(user).not.toContain(record.testId + '"');
  });

  test('a UUID in the agent’s own data is evidence and stays', async () => {
    const id = '0b9c3c1e-7c57-4d0c-9d07-0a3f0f6d1f11';
    const record = await runAgent(() => ({ order: id }), { input: null });
    expect(judgePrompt(record, { criterion: 'x' }).user).toContain(id);
  });
});

describe('the reply', () => {
  test('is asked for in the order explanation, ids, verdict, with the IDs listed', async () => {
    const { schema } = judgePrompt(await toolRun(), { criterion: 'x' });
    expect(Object.keys(schema.properties as object)).toEqual(['explanation', 'ids', 'verdict']);
    expect(schema).toMatchObject({
      required: ['explanation', 'ids', 'verdict'],
      properties: { ids: { items: { enum: ['e1', 'e2', 'e3', 'e4', 'e5', 's1'] } } },
    });
  });

  test('lists at most 250 IDs, and still checks the reply above that', async () => {
    /** `agent.started` and `agent.completed` make two of the events. */
    const promptFor = async (events: number) => {
      const agent = defineAdapter({
        name: 'chatty',
        capabilities: { tools: 'unavailable', models: 'unavailable' },
        execute(_: null, context: ExecutionContext) {
          for (let i = 0; i < events - 2; i++) context.observe({ type: 'output', result: i });
        },
      });
      const record = await runAgent(agent, { input: null });
      expect(record.events).toHaveLength(events);
      return { record, prompt: judgePrompt(record, { criterion: 'x' }) };
    };
    const { prompt: listed } = await promptFor(250);
    expect(listed.schema).toHaveProperty('properties.ids.items.enum.length', 250);

    const { record, prompt } = await promptFor(251);
    expect(prompt.schema).toHaveProperty('properties.ids.items', { type: 'string' });
    expect(prompt.parse(reply({ ids: ['e251'] })).ids).toEqual([record.events[250]!.id]);
    expect(() => prompt.parse(reply({ ids: ['e252'] }))).toThrow('The judge cited "e252"');
  });

  test('gets the record’s own IDs back', async () => {
    const record = await toolRun();
    const { parse } = judgePrompt(record, { criterion: 'x' });
    expect(parse(reply({ ids: ['e4', 's1'] })).ids).toEqual([record.events[3]!.id, record.state![0]!.id]);
  });

  test('names an ID that does not exist', async () => {
    const record = await toolRun();
    const { parse } = judgePrompt(record, { criterion: 'x' });
    for (const id of ['e6', record.id, record.events[0]!.id])
      expect(() => parse(reply({ ids: ['e1', id] }))).toThrow(`The judge cited "${id}", which is not in the evidence it was given.`);
    const custom: Evaluator = {
      evaluate: async (_evidence, { criterion }) => ({
        criterion,
        verdict: 'pass',
        explanation: 'Checked.',
        evidence: [{ eventId: 'made-up' }],
        evaluator: { provider: 'local', model: 'x' },
      }),
    };
    await expect(evaluate(record, 'x', custom)).rejects.toThrow('Evaluator cited nonexistent evidence: "made-up".');
  });
});

describe('OpenAI and Ollama settings', () => {
  const sent = async (record: Execution, build: (fetch: typeof globalThis.fetch) => Evaluator) => {
    let body: Record<string, unknown> = {};
    const judge = build(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ model: 'm', choices: [{ message: { content: reply({}) } }] });
    });
    expect((await evaluate(record, 'x', judge)).evidence).toEqual([{ eventId: record.events[0]!.id }]);
    return body;
  };

  test('temperature and effort are sent only when set', async () => {
    const record = await runAgent(() => 'ok', { input: null });
    const openai = await sent(record, (fetch) => openAIEvaluator({ apiKey: 'k', model: 'm', temperature: 0, effort: 'low', fetch }));
    expect(openai).toMatchObject({ temperature: 0, reasoning_effort: 'low' });
    const ollama = await sent(record, (fetch) => ollamaEvaluator({ model: 'm', temperature: 0.2, effort: 'none', fetch }));
    expect(ollama).toMatchObject({ temperature: 0.2, reasoning_effort: 'none' });
    const plain = await sent(record, (fetch) => openAIEvaluator({ apiKey: 'k', model: 'm', fetch }));
    expect(plain).not.toHaveProperty('temperature');
    expect(plain).not.toHaveProperty('reasoning_effort');
  });

  test('bad values are refused before any call', () => {
    expect(() => openAIEvaluator({ apiKey: 'k', model: 'm', temperature: 3 })).toThrow();
    expect(() => ollamaEvaluator({ model: 'm', effort: ' ' })).toThrow();
  });
});
