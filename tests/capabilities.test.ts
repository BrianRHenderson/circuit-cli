import { expect, test } from 'vitest';
import { controlled, createEnvironment, defineAdapter, runAgent } from '../src/core.js';

const execute = async (
  input: string,
  ctx: Parameters<Parameters<typeof defineAdapter<string, string>>[0]['execute']>[1],
) => {
  await ctx.callTool('read', { input });
  const reply = await ctx.callModel({ input });
  return reply.type === 'text' ? reply.text : '';
};

test("'controlled' expands to full tool and model coverage with interception", async () => {
  const short = defineAdapter<string, string>({ name: 'short', capabilities: 'controlled', execute });
  const long = defineAdapter<string, string>({
    name: 'long',
    capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true },
    execute,
  });
  expect(short.capabilities).toEqual(long.capabilities);
  expect(short.capabilities).not.toBe(controlled);
  const records = [];
  for (const agent of [short, long]) {
    const env = createEnvironment();
    env.tools.mock('read', 1);
    env.model.respondWithText('done');
    records.push(await runAgent(agent, { input: 'x' }, env));
  }
  expect(records[0]!.coverage).toEqual(records[1]!.coverage);
});

test('the controlled constant spreads into a longer declaration', () => {
  const agent = defineAdapter<string, string>({
    name: 'chat',
    capabilities: { ...controlled, conversation: true },
    execute,
  });
  expect(agent.capabilities).toMatchObject({ tools: 'complete', conversation: true, interceptModels: true });
  // @ts-expect-error only 'controlled' is a valid shorthand
  defineAdapter({ name: 'bad', capabilities: 'everything', execute });
});
