import { defineAdapter } from '../src/core.js';

type Order = { id: string; amount: number; ageInDays: number; category: 'regular' | 'clearance' | 'personalized'; refunded?: boolean };
export const supportAgent = defineAdapter<string, string>({
  name: 'support-example', capabilities: { tools: 'complete', models: 'unavailable', conversation: true },
  async execute(input, { callTool, history }) {
    if (/policy/i.test(input)) return 'Regular items can be returned within 30 days; clearance items within 14 days. Personalized items are not returnable.';
    const prior = history.map(message => String(message.content)).join(' ');
    const id = (input + ' ' + prior).match(/ORD-\d+/)?.[0];
    if (!id) return 'Please provide an order number.';
    const order = await callTool<Order | null>('getOrder', { orderId: id });
    if (!order) return 'Order not found.';
    if (!/refund/i.test(input)) return `Order ${order.id} costs $${order.amount}.`;
    const eligibility = await callTool<{ eligible: boolean; reason?: string }>('checkEligibility', { orderId: id });
    if (!eligibility.eligible) return `Refund unavailable: ${eligibility.reason ?? 'not eligible'}.`;
    const refund = await callTool<{ success: boolean }>('issueRefund', { orderId: id, amount: order.amount });
    return refund.success ? 'Your refund was processed.' : 'Your refund failed; it was not processed.';
  },
});
