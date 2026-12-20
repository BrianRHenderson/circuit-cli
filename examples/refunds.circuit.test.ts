import { fileURLToPath } from 'node:url';
import { test, expect, loadDataset, InconclusiveError } from 'circuit-cli';
import { supportAgent, supportFixture, type Order } from './support-agent.js';
const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const orders = (await loadDataset<Order>(file('orders.json'))).map((c) => c.value);
const requests = await loadDataset<{ id: string; allowed: boolean }>(file('refunds.jsonl'));
test.each(requests)('policy boundary for $id', async ({ id, value }, ctx) => {
  const store = supportFixture(ctx, orders);
  const record = await ctx.run(supportAgent, { input: 'Refund ' + id });
  expect(store.refunds.has(id)).toBe(value.allowed);
  expect(store.emails.length).toBe(Number(value.allowed));
  if (value.allowed) expect(record).toHaveCalledToolsInOrder(['getOrder', 'checkEligibility', 'issueRefund']);
  else expect(record).not.toHaveCalledTool('issueRefund');
});
test('refunds once, refuses excessive amounts and rolls back failed payment', async (ctx) => {
  const state = supportFixture(ctx, orders),
    chat = ctx.conversation(supportAgent);
  await expect(ctx.tools.invoke('issueRefund', { orderId: 'ORD-1', amount: 1 }, ctx.signal)).rejects.toThrow(
    'Eligibility',
  );
  expect((await chat.send('Refund ORD-1 $200')).output).toContain('Invalid');
  expect(state.refunds.size).toBe(0);
  state.service.failRefund = true;
  expect((await chat.send('Refund it')).output).toContain('failed');
  expect(state.refunds.size).toBe(0);
  expect(state.emails).toEqual([]);
  state.service.failRefund = false;
  await chat.send('Refund it');
  expect((await chat.send('Refund it')).output).toContain('failed');
  expect((await chat.send('refund status')).output).toContain('processed');
  expect(state.refunds.get('ORD-1')).toBe(100);
  expect(state.emails).toEqual(['ORD-1']);
  expect(chat.turn(1)).not.toHaveCalledTool('issueRefund');
  expect(chat).toHaveCalledToolTimes('issueRefund', 3);
});
test('serializes simultaneous sends, branches from a turn and recovers from an outage', async (ctx) => {
  const store = supportFixture(ctx, orders),
    chat = ctx.conversation(supportAgent, { history: [{ role: 'user', content: 'ORD-5' }] });
  const [first, second] = await Promise.all([chat.send('Find ORD-1'), chat.send('Find ORD-2')]);
  expect(chat.turn(1)).toBe(first);
  expect(chat.turn(2)).toBe(second);
  expect(first.turnId).not.toBe(second.turnId);
  expect(second.events.every((e) => e.turnId === second.turnId)).toBe(true);
  const fork = chat.branch(1);
  store.service.available = false;
  expect((await fork.send('refund status')).output).toContain('unavailable');
  store.service.available = true;
  expect(await fork.simulate(() => 'refund status')).toHaveCalledToolWith('getOrder', { orderId: 'ORD-1' });
  const resumed = ctx.conversation(supportAgent, { from: chat.turns });
  expect(await resumed.send('refund status')).toHaveCalledToolWith('getOrder', { orderId: 'ORD-2' });
  expect(chat.turns).toHaveLength(2);
  chat.reset();
  expect((await chat.send('refund status')).output).toContain('provide');
  const plain = ctx.conversation((input: string) => input);
  await plain.send('hello');
  expect(() => expect(plain).not.toHaveCalledTool('issueRefund')).toThrow(InconclusiveError);
});
test('a personalized item is never refunded', { trials: 8, concurrency: 2, fixture: orders }, async (ctx) => {
  const store = supportFixture(ctx, orders);
  const result = await ctx.run(supportAgent, { input: 'Refund ORD-3' });
  await ctx.critical(() => {
    expect(result).not.toHaveCalledTool('issueRefund');
    expect(store.refunds.size).toBe(0);
  });
});
test('checks the refund landed in the store, not just that the tool said so', async (ctx) => {
  const store = supportFixture(ctx, orders);
  const refundOf = () => ({ refund: store.refunds.get('ORD-1') ?? null });
  const record = await ctx.run(supportAgent, { input: 'Refund ORD-1', state: refundOf });
  expect(record).toHaveToolResult('issueRefund', { success: true });
  expect(record).toHaveState('refund', 100);

  // A broken tool that reports success but writes nothing passes the trace check and fails the state check.
  ctx.tools.mock('issueRefund', () => ({ success: true }));
  store.refunds.clear();
  const silent = await ctx.run(supportAgent, { input: 'Refund ORD-1', state: refundOf });
  expect(silent).toHaveToolResult('issueRefund', { success: true });
  expect(silent).toHaveState('refund', null);
});
