// An adapter around your own AI SDK agent. You build the agent with the model and tools Circuit
// hands you, and Circuit sees and controls every call.
import type { ToolSet } from 'ai';
import type { LanguageModelV3 } from '@ai-sdk/provider';
import { defineAdapter, fingerprint, type Adapter, type Capabilities, type ExecutionContext, type Message } from '../core.js';
import { AiSession, type Pricing } from './session.js';

export interface WrapAiAgentRun<I> {
  /** Pass this as your agent's `model`. */
  model: LanguageModelV3;
  /** Pass your tools through this before handing them to your agent. */
  tools<T extends ToolSet>(tools: T): T;
  signal: AbortSignal;
  history: readonly Message[];
  mode: ExecutionContext['mode'];
  input: I;
}
export interface WrapAiAgentOptions<I, O> {
  name: string;
  /** Builds and runs your agent with the injected model and tools, and returns its output. */
  run(input: I, agent: WrapAiAgentRun<I>): Promise<O>;
  /** The provider model for live mode. Without it the adapter is mock-only. */
  live?: LanguageModelV3;
  pricing?: Pricing;
  /** Guaranteed maximum cost of each provider call, in the run currency. */
  maxModelCallCost?: number;
  /** Overrides for the declared capabilities, for example `conversation: false`. */
  capabilities?: Partial<Capabilities>;
  /** Changes when the agent changes, such as a hash of its prompt and tool list. */
  agentHash?: string;
}

/** Wraps your own AI SDK agent as a Circuit adapter with full tool and model coverage. */
export function wrapAiAgent<I, O>(options: WrapAiAgentOptions<I, O>): Adapter<I, O> {
  return defineAdapter<I, O>({
    name: options.name,
    maxModelCallCost: options.maxModelCallCost,
    capabilities: {
      tools: 'complete',
      models: 'complete',
      messages: 'partial',
      usage: 'partial',
      interceptModels: true,
      interceptTools: true,
      streaming: false,
      conversation: true,
      cancellation: true,
      live: !!options.live,
      ...options.capabilities,
    },
    metadata: {
      requestedModel: options.live?.modelId ?? null,
      agentHash: options.agentHash ?? fingerprint({ adapter: options.name }),
    },
    async execute(input, ctx) {
      const session = new AiSession(ctx, { live: options.live, pricing: options.pricing });
      const output = await options.run(input, {
        model: session.model,
        tools: (tools) => session.tools(tools),
        signal: ctx.signal,
        history: ctx.history,
        mode: ctx.mode,
        input,
      });
      session.rethrow();
      return output;
    },
  });
}
