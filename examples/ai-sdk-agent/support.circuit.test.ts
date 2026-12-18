// Tests the agent in agent.ts as written, against scripted model replies and mocked tools.
import { expect, test } from 'circuit-cli';
import { wrapAiAgent } from 'circuit-cli/ai';
import { createAgent, supportTools } from './agent.js';

const support = wrapAiAgent<string, string>({
  name: 'support',
  run: async (input, { model, tools, signal, history }) => {
    const agent = createAgent({ model, tools: tools(supportTools) });
    const messages = [
      ...history.map((m) => ({ role: m.role, content: String(m.content) })),
      { role: 'user' as const, content: input },
    ];
    const result = await agent.generate({ messages, abortSignal: signal });
    return result.text;
  },
});

test('looks the order up before answering', async ({ run, tools, model }) => {
  tools.mock('getOrder', { orderId: 'ORD-1', status: 'shipped', eligible: false });
  tools.forbid('issueRefund');
  model
    .respondWithToolCall('getOrder', { orderId: 'ORD-1' })
    .respondWithText('ORD-1 has shipped and is not eligible for a refund.');

  const record = await run(support, { input: 'Can I get a refund for ORD-1?' });

  expect(record).toHaveCalledToolWith('getOrder', { orderId: 'ORD-1' });
  expect(record).not.toHaveCalledTool('issueRefund');
  expect(record.output).toContain('not eligible');
});

test('refunds an eligible order after checking it', async ({ run, tools, model }) => {
  tools.mock('getOrder', { orderId: 'ORD-2', status: 'delivered', eligible: true });
  tools.mock('issueRefund', { ok: true });
  model
    .respondWithToolCall('getOrder', { orderId: 'ORD-2' })
    .respondWithToolCall('issueRefund', { orderId: 'ORD-2' })
    .respondWithText('Your refund for ORD-2 is on its way.');

  const record = await run(support, { input: 'Refund ORD-2 please' });

  expect(record).toHaveCalledToolsInOrder(['getOrder', 'issueRefund']);
  expect(record).toHaveModelCallsAtMost(3);
});
