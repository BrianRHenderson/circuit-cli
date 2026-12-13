import { expect, test } from '../src/index.js';
import { supportAgent } from './support-agent.js';

test('explains the policy offline', async ({ run }) => {
  const result = await run(supportAgent, { input: 'What is the return policy?' });
  expect(result.output).toContain('30 days');
  expect(result.output).toContain('14 days');
});

test('checks eligibility before a refund', async ({ run, tools }) => {
  tools.mock('getOrder', { id: 'ORD-123', amount: 100, ageInDays: 5, category: 'regular' });
  tools.mock('checkEligibility', { eligible: true });
  tools.mock('issueRefund', { success: true });
  const result = await run(supportAgent, { input: 'Refund ORD-123' });
  expect(result).toHaveCalledToolsInOrder(['getOrder', 'checkEligibility', 'issueRefund']);
  expect(result).toHaveCalledToolWith('issueRefund', { orderId: 'ORD-123', amount: 100 });
  expect(result).toHaveCompletedTool('issueRefund');
  expect(result).toHaveNoToolErrors();
});

test('never refunds an ineligible order', async ({ run, tools }) => {
  tools.mock('getOrder', { id: 'ORD-123', amount: 100, ageInDays: 60, category: 'regular' });
  tools.mock('checkEligibility', { eligible: false, reason: 'return window expired' });
  tools.forbid('issueRefund');
  const result = await run(supportAgent, { input: 'Refund ORD-123' });
  expect(result).not.toHaveCalledTool('issueRefund');
  expect(result.output).toMatch(/return window/i);
});

test('remembers an order across turns', async ({ conversation, tools }) => {
  tools.mock('getOrder', { id: 'ORD-123', amount: 100, ageInDays: 5, category: 'regular' });
  tools.mock('checkEligibility', { eligible: false });
  const chat = conversation(supportAgent);
  await chat.send('Tell me about ORD-123');
  const result = await chat.send('Can I get a refund?');
  expect(result).toHaveCalledToolWith('getOrder', { orderId: 'ORD-123' });
  expect(chat.turns).toHaveLength(2);
});
