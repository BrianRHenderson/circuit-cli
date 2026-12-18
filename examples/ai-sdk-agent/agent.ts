// A support agent as it might ship in an app: a Vercel AI SDK ToolLoopAgent with real tools.
// The only change made for testing is that createAgent takes its model and tools as parameters.
import { ToolLoopAgent, stepCountIs, tool, type LanguageModel, type ToolSet } from 'ai';
import { z } from 'zod';

export const instructions =
  'You help customers with orders. Look the order up before answering. Refund only eligible orders.';

/** The app's real tools. In tests, Circuit replaces each execute with a mock. */
export const supportTools = {
  getOrder: tool({
    description: 'Look up an order by ID',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }): Promise<Record<string, unknown>> => {
      throw new Error('The real order service is not available in this example: ' + orderId);
    },
  }),
  issueRefund: tool({
    description: 'Refund an eligible order',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }): Promise<Record<string, unknown>> => {
      throw new Error('The real payment service is not available in this example: ' + orderId);
    },
  }),
};

export function createAgent({ model, tools }: { model: LanguageModel; tools: ToolSet }) {
  return new ToolLoopAgent({ model, tools, instructions, stopWhen: stepCountIs(5) });
}
