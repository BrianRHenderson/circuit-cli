// A support agent with no model: it routes requests with regular expressions, so the fixtures,
// datasets and refund rules can be shown without scripting model replies. For a Vercel AI SDK
// agent with a model, see ai-sdk-agent/.
import { defineAdapter, type Environment } from 'circuit-cli/core';

export type Order = {
  id: string;
  amount: number;
  ageInDays: number;
  category: 'regular' | 'clearance' | 'personalized';
};
interface Request {
  orderId: string;
  amount?: number;
}
export function eligibility(order: Order) {
  if (order.category === 'personalized') return { eligible: false, reason: 'personalized item' };
  const limit = order.category === 'clearance' ? 14 : 30;
  return order.ageInDays <= limit ? { eligible: true } : { eligible: false, reason: 'return window expired' };
}
export function supportFixture({ tools }: Pick<Environment, 'tools'>, seed: Order[]) {
  const orders = new Map(seed.map((order) => [order.id, { ...order }]));
  const refunds = new Map<string, number>(),
    approved = new Set<string>(),
    emails: string[] = [];
  const service = { available: true, failRefund: false };
  tools.mock('getOrder', ({ orderId }: Request) => {
    if (!service.available) throw Error('Order service unavailable');
    return orders.get(orderId) ?? null;
  });
  tools.mock('checkEligibility', ({ orderId }: Request) => {
    const order = orders.get(orderId);
    if (!order) return { eligible: false, reason: 'unknown order' };
    const decision = eligibility(order);
    if (decision.eligible) approved.add(orderId);
    return decision;
  });
  tools.mock('getRefundStatus', ({ orderId }: Request) => ({ refunded: refunds.has(orderId) }));
  tools.mock('issueRefund', ({ orderId, amount }: Request) => {
    const order = orders.get(orderId);
    if (!order || !approved.delete(orderId) || !eligibility(order).eligible)
      throw Error('Eligibility required.');
    if (!amount || !Number.isFinite(amount) || amount < 0 || amount > order.amount)
      throw Error('Invalid amount.');
    if (refunds.has(orderId)) throw Error('Duplicate refund.');
    refunds.set(orderId, amount);
    try {
      if (service.failRefund) throw Error('Payment unavailable.');
      emails.push(orderId);
      return { success: true };
    } catch (error) {
      refunds.delete(orderId);
      throw error;
    }
  });
  return { orders, refunds, emails, service };
}
export const supportAgent = defineAdapter<string, string>({
  name: 'support-example',
  capabilities: { tools: 'complete', models: 'unavailable', conversation: true, interceptTools: true },
  async execute(input, { callTool, history }) {
    if (/policy/i.test(input))
      return 'Regular items can be returned within 30 days. Clearance items have 14 days. Personalized items are not returnable.';
    const prior = history
      .filter((m) => m.role === 'user')
      .reverse()
      .map((m) => String(m.content))
      .join(' ');
    const id = (input + ' ' + prior).match(/ORD-\d+/i)?.[0].toUpperCase();
    if (!id) return 'Please provide an order number.';
    const args = { orderId: id };
    let order: Order | null;
    try {
      order = await callTool('getOrder', args);
    } catch {
      return 'Order service unavailable. Please try again.';
    }
    if (!order) return 'Order not found.';
    if (!/refund/i.test(input)) return 'Order ' + id + ' costs $' + order.amount + '.';
    try {
      if (/status/i.test(input)) {
        const status = await callTool<{ refunded: boolean }>('getRefundStatus', args);
        return status.refunded ? 'Refund processed for ' + id + '.' : 'No refund recorded for ' + id + '.';
      }
      const result = await callTool<{ eligible: boolean; reason?: string }>('checkEligibility', args);
      if (!result.eligible) return 'Refund unavailable. ' + (result.reason ?? 'Not eligible') + '.';
      const amount = Number(input.match(/\$(\d+(?:\.\d+)?)/)?.[1] ?? order.amount);
      if (amount <= 0 || amount > order.amount) return 'Invalid refund amount.';
      const refund = await callTool<{ success: boolean }>('issueRefund', { ...args, amount });
      if (refund.success) return 'Your refund was processed.';
    } catch {
      return 'Refund failed. Check the status before retrying.';
    }
    return 'Your refund failed.';
  },
});
