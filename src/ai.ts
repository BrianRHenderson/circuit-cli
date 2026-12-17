// circuit-cli/ai: test Vercel AI SDK agents. `wrapAiAgent` wraps the agent you ship; `aiAgent`
// builds one from tool schemas; `AiSession` is the model and tools underneath both.
export { aiAgent, type AIOptions } from './ai/agent.js';
export { wrapAiAgent, type WrapAiAgentOptions, type WrapAiAgentRun } from './ai/wrap.js';
export { AiSession, type Pricing, type SessionOptions } from './ai/session.js';
export { interceptOwnTools } from './ai/intercept.js';
