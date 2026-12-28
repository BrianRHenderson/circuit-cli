---
description: Put the agent you already ship under test, without rewriting it.
---

# Test your existing agent

Circuit sees and controls the calls that go through it. To test the agent you ship, rather than a copy, your agent needs one small change: take its model and tools as parameters instead of creating them inside. Then the test hands it Circuit's model and tools, and production code hands it the real ones.

This page shows that change for the common shapes of agent.

## The one change

Before, the agent creates its own model client and tool registry:

```ts [src/agent.ts]
import { openai } from '@ai-sdk/openai';

export const agent = new ToolLoopAgent({
  model: openai('gpt-5'),
  tools: supportTools,
  instructions,
});
```

After, a factory takes them. Production code calls it with the real model and tools, so nothing else changes:

```ts [src/agent.ts]
export function createAgent({ model, tools }: { model: LanguageModel; tools: ToolSet }) {
  return new ToolLoopAgent({ model, tools, instructions });
}

export const agent = createAgent({ model: openai('gpt-5'), tools: supportTools });
```

## Vercel AI SDK agents

`wrapAiAgent` from `circuit-cli/ai` gives your factory a Circuit model and wraps your tools. Each tool keeps its description and input schema, so the model sees exactly what it sees in production, but its `execute` is replaced by a Circuit call. In mock mode results come from `tools.mock`, and your real `execute` never runs.

```ts [tests/support.circuit.test.ts]
import { expect, test } from 'circuit-cli';
import { wrapAiAgent } from 'circuit-cli/ai';
import { createAgent, supportTools } from '../src/agent.js';

const support = wrapAiAgent<string, string>({
  name: 'support',
  run: async (input, { model, tools, signal, history }) => {
    const agent = createAgent({ model, tools: tools(supportTools) });
    const messages = [
      ...history.map((m) => ({ role: m.role, content: String(m.content) })),
      { role: 'user' as const, content: input },
    ];
    return (await agent.generate({ messages, abortSignal: signal })).text;
  },
});

test('looks the order up before answering', async ({ run, tools, model }) => {
  tools.mock('getOrder', { status: 'shipped' });
  model.respondWithToolCall('getOrder', { orderId: 'ORD-1' }).respondWithText('It shipped.');

  const record = await run(support, { input: 'Where is ORD-1?' });

  expect(record).toHaveCalledToolWith('getOrder', { orderId: 'ORD-1' });
});
```

The adapter declares full tool and model coverage, so absence checks such as `not.toHaveCalledTool('issueRefund')` are decisive. A tool call that fails, is blocked or has invalid arguments fails the run, even when it happens on the agent's last step. Arguments are checked with the tool's own input schema: Zod and Standard Schema tools are validated, and a plain `jsonSchema()` without a `validate` function is passed through unchecked.

`history` holds earlier turns when the test runs a conversation; pass it on so multi-turn tests see the same context. Every option is listed in the [API reference](/reference/api#wrapaiagent-options).

Records carry an `agentHash` so baselines can tell when the agent changed. Circuit can't see inside your factory, so the hash is empty unless you pass `agentHash`, for example a hash of your system prompt and tool names.

The [`examples/ai-sdk-agent`](https://github.com/BrianRHenderson/circuit-cli/tree/main/examples/ai-sdk-agent) folder has this setup end to end.

### Live runs with your real tools

Pass your provider model as `live` to allow live mode. In live mode Circuit runs only tools that the test intercepts, so running the real tools stays a deliberate choice. `interceptOwnTools` registers each tool's own `execute`, leaving out any you name:

```ts
import { interceptOwnTools, wrapAiAgent } from 'circuit-cli/ai';

const support = wrapAiAgent({ name: 'support', live: openai('gpt-5'), run: /* as above */ });

test('live smoke', { mode: 'live', trials: 3 }, async ({ run, tools }) => {
  interceptOwnTools(tools, supportTools, { except: ['issueRefund'] });
  tools.forbid('issueRefund');
  const record = await run(support, { input: 'Where is ORD-1?' });
  expect(record).toHaveCompletedTool('getOrder');
});
```

### Lower level: `AiSession`

`wrapAiAgent` is built on `AiSession`, which you can use inside your own adapter: `new AiSession(context, { live })` has a `model`, a `tools(toolSet)` method and `rethrow()`, which throws the first tool failure after your agent returns.

## OpenAI and Anthropic SDK agents

If your agent calls the OpenAI or Anthropic SDK directly and runs its own tool loop, wrap the client and the tool functions you already pass in. `wrapOpenAI` and `wrapAnthropic` return the same client with these methods routed through Circuit:

| Wrapper | Routed methods |
| --- | --- |
| `wrapOpenAI` | `create` and `parse` of `chat.completions` and `responses` |
| `wrapAnthropic` | `messages.create` and `messages.parse` |

Other methods, such as `embeddings.create`, can't be scripted. In mock mode they are blocked before any request is sent, and the execution fails with an error that names the request. In live mode they call the API directly and aren't recorded. The record's model coverage then drops to `partial`, so a check such as `toHaveModelCallsAtMost` is inconclusive instead of passing on a wrong count. A `GET`, such as `models.list`, doesn't lower it. `withOptions()` returns another wrapped client. Replies keep the SDK's own shape, so your loop's code and types don't change. `controlledTools` returns functions with the same names and signatures as your tools, routed through Circuit.

The block has limits:

- A client without `withOptions`, including older SDK versions such as `openai` 4.104.0 and `@anthropic-ai/sdk` 0.39.0, isn't blocked. Its other methods still send real requests in mock mode.
- The SDKs' WebSocket classes, such as `OpenAIRealtimeWebSocket`, don't use `fetch`, so they aren't blocked.
- Anthropic token exchanges that use the parent client's `fetch` aren't blocked.
- An OpenAI client with X.509 workload identity can't be wrapped in mock mode.
- In live mode, coverage doesn't drop for WebSocket classes, or for a client whose copy would act differently: one that can't be copied, a subclass whose constructor changes its settings, or a client with a stubbed method.
- In live mode, set a stub on the client before you wrap it. Outside the routed methods, one that is set later isn't used.
- In mock mode the wrapped client is a copy, so a stub set on your original client doesn't reach it at all. Set it on the wrapped client.

OpenAI's web search, code interpreter and other built-in tools run inside a `responses` call. Circuit records the call and its text, but not those tools, so tool coverage drops to `partial`. A reply with nothing but such a call, for example `computer_call`, fails.

Anthropic server tools and MCP tools also lower tool coverage to `partial`. The wrapped `messages.stream` helper throws synchronously in both modes because streaming is unsupported.

Circuit disables automatic SDK retries on routed OpenAI and Anthropic requests. Use [trial retries](/guide/trials#retries) to count each new request against the budget.

```ts [src/agent.ts]
export async function answer(question: string, client: OpenAI, tools: typeof supportTools) {
  // your existing loop: client.chat.completions.create(...), then tools.getOrder(...)
}
```

```ts [tests/answer.circuit.test.ts]
import OpenAI from 'openai';
import { defineAdapter } from 'circuit-cli';
import { controlledTools, wrapOpenAI } from 'circuit-cli/openai';

const client = new OpenAI();
const agent = defineAdapter<string, string>({
  name: 'answer',
  capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true, live: true },
  execute: (question, context) => answer(question, wrapOpenAI(client, context), controlledTools(context, supportTools)),
});
```

In mock mode the wrapped client returns your scripted replies, shaped as OpenAI chat completions, OpenAI responses or Anthropic messages, and never calls the API. In live mode it calls the real method and records the token counts; pass `{ pricing }` to estimate cost. In live mode, tools run only when the test intercepts them, for example `tools.intercept('getOrder', supportTools.getOrder)`.

`circuit-cli/anthropic` exports `wrapAnthropic` the same way. Both are non-streaming: a request with `stream: true` fails. A reply with a refusal, or with no text and no tool calls, fails the call with a message that says so. The wrapped method returns a plain promise, so SDK extras such as `.withResponse()` aren't available on it. Neither SDK is a dependency of Circuit; the wrappers work with any client that has the same method. The `parse` methods need a real OpenAI client.

## A hand-written agent loop

If your agent calls some other model API and dispatches tools itself, inject two functions: one that calls the model and one that calls a tool. In production they wrap your SDK client and tool registry. In the test, an adapter passes `context.callModel` and `context.callTool`:

```ts [src/agent.ts]
export interface AgentDeps {
  callModel(messages: Message[]): Promise<ModelResponse>;
  callTool(name: string, input: Record<string, unknown>): Promise<unknown>;
}

export async function answer(question: string, deps: AgentDeps) {
  const reply = await deps.callModel([{ role: 'user', content: question }]);
  if (reply.type === 'tool_call') return JSON.stringify(await deps.callTool(reply.name, reply.input));
  return reply.type === 'text' ? reply.text : '';
}
```

```ts [tests/answer.circuit.test.ts]
const agent = defineAdapter<string, string>({
  name: 'answer',
  capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true },
  execute: (question, context) =>
    answer(question, {
      callModel: (messages) => context.callModel({ messages }),
      callTool: (name, input) => context.callTool(name, input),
    }),
});
```

`callModel` returns Circuit's normalized `ModelResponse`: `{ type: 'text', text }`, `{ type: 'tool_call', name, input }` or `{ type: 'tool_calls', text?, calls }`, where `text` is what the model wrote next to the calls. Leave `text` out when it is blank, because an empty or whitespace-only `text` is rejected. If your loop works with your SDK's own response type, translate in the production `callModel`. For live runs, connect your real client with [`model.connect`](/guide/live-mode#model-providers).

## Inject a provider method

If your service accepts a function, define the model call once and bind it inside each execution. The service receives a typed asynchronous function. It can keep its own validation, retries and writes.

```ts
import { defineAdapter, defineModelCall } from 'circuit-cli';

const verification = defineModelCall({
  name: 'verify',
  prompt: ({ claim }: { claim: string }) => claim,
  call: (prompt, signal) => client.complete(prompt, signal),
  parse: (text) => verdictSchema.parse(JSON.parse(text)),
});

const worker = defineAdapter({
  name: 'review',
  capabilities: { models: 'complete', tools: 'unavailable', live: true },
  execute(claim: string, ctx) {
    return review(claim, verification.bind(ctx), save);
  },
});
```

Here `review` calls the provider with `{ claim }` and passes the verdict to `save`. In mock mode, script the reply with `model.respondWithText`. In live mode, the client returns text or `{ text, usage }`. Both paths use the same parser. Use [state](/guide/fixtures#checking-the-record-not-just-the-trace) to check the saved verdict.

Bind inside `execute` and use the function only during that execution. Each call shares the worker's trace, cancellation signal and budgets. The worker declares coverage, live support and any maximum cost per call. A bound method cannot account for other SDK calls made directly by your service.

The [runnable example](https://github.com/BrianRHenderson/circuit-cli/blob/main/examples/provider-injection.circuit.test.ts) runs one service with two providers whose replies differ in shape, one of them without usage. Only the function that calls the client changes. Both clients are local stand-ins. From a built checkout, run `node dist/cli.js test examples/provider-injection.circuit.test.ts` without credentials.

## A single prompt

For code that sends one prompt and parses the reply, with no tools, use [`defineModelCall`](/guide/live-mode#single-call-units). It needs no change to your code beyond exporting the prompt builder and parser.

## Checklist

- Every model and tool call goes through what you inject. A direct `fetch` or SDK call elsewhere is invisible to Circuit.
- Declare `complete` coverage only when that's true. [Adapter conformance](/guide/adapter-conformance) checks the declaration.
- Keep `tools.forbid` on anything destructive, in mock and live mode alike.
