---
description: Run agents against real tools and models, safely and deliberately.
---

# Live mode

Mock mode is the default and should cover most of your suite. Live mode runs real tool handlers and a real model, for smoke tests and for measuring real-world pass rates.

## Requirements

A run is live only when **all** of these hold:

1. The adapter declares `capabilities.live: true`. The [AI SDK adapter](/guide/ai-sdk) does when given a `model`.
2. The run's mode is `'live'`, set on the run, the test, the suite, the config, or with `--mode live`.
3. Live mode isn't disabled by `allowLive: false` at any layer.
4. Every tool the agent calls has a handler from `tools.intercept`, and the model has a provider from `model.connect` or the adapter.

Missing handlers are blocked before dispatch, just like unmocked tools in mock mode. `tools.forbid` still applies.

When an adapter fails requirement 1, the test stops scheduling trials and reports one grouped diagnostic with the number of blocked trials. A trial that ran other executions before reaching that adapter still counts as blocked, but keeps what it collected: the terminal report prints it as `Trial N blocked after M executions` with its traces and evidence files, and the JSON and JUnit reports keep its records, findings and metrics. Trials that never started have no records.

## Example

```ts
test('live smoke test', { mode: 'live', trials: 5, minPassRate: 0.8, testBudget: { cost: 0.25 } }, async ({ run, tools, model }) => {
  tools.intercept('getOrder', ({ orderId }, signal) => ordersApi.get(orderId, { signal }));
  tools.forbid('issueRefund');
  model.connect(myProvider);

  const record = await run(agent, { input: 'Where is ORD-1?' });
  expect(record).toHaveCompletedTool('getOrder');
});
```

## Model providers

A provider is a function from the model input and an abort signal to a reply:

```ts
model.connect(async (input, signal) => {
  const response = await callMyLLM(input, { signal });
  return {
    result: { type: 'text', text: response.text },
    usage: { tokens: response.usage.total, cost: response.cost, source: 'provider' },
  };
});
```

For estimated costs, use `source: 'estimate'` and set `pricing` to a description of the price you used. Keep every amount in a run in the same currency.

## Single-call units

To use a model call inside a worker, [inject a provider method](/guide/wrapping-agents#inject-a-provider-method) with `unit.bind(ctx)`.

Not every model call lives in an agent loop. For code that sends one prompt and parses the reply, with no tools, `defineModelCall` builds the adapter:

```ts
import { defineModelCall } from 'circuit-cli';

const format = defineModelCall({
  name: 'format',
  prompt: (input: { bullet: string }) => buildFormatPrompt(input),
  call: (prompt, signal) => ollama.generate(prompt, { signal }), // live mode only
  parse: (text) => formatSchema.parse(JSON.parse(text)), // both modes
});

test('format: no numbers added', { mode: 'live', trials: 10, minPassRate: 0.9 }, async ({ run }) => {
  const record = await run(format, { input: { bullet: 'Led the migration' } });
  expect(record.output.text).not.toMatch(/\d/);
});
```

In mock mode, script the reply with `model.respondWithText(…)`. `call` may return the text alone or `{ text, usage }`. Put the app's own output validation in `parse`: if it throws, the trial fails and counts against the pass rate.

### Pass usage to your application

A parser can map Circuit's validated usage to your service's return type. For example, a service that stores total tokens can use this parser with `defineModelCall`:

```ts
parse: (text, { usage }) => ({
  verdict: verdictSchema.parse(JSON.parse(text)),
  usage: usage.tokens === undefined ? undefined : { total_tokens: usage.tokens },
}),
```

Each reply has its own usage, including concurrent calls through `bind(ctx)`. A scripted reply can supply it with `model.respondWithText('{"supported":true}', { tokens: 7 })`. An unmetered reply supplies an empty usage object. A reported zero stays zero. Parsers that only read text still work. Wrap functions that interpret a second argument as options with `(text) => myParser(text)`.

### Token breakdowns

A provider or script can report any of four optional nonnegative integer counts.

```ts
model.respondWithText('{"supported":true}', {
  inputTokens: 400,
  outputTokens: 67,
  cachedTokens: 100,
  reasoningTokens: 12,
});
```

The total is **467**. Cached reads are part of input and reasoning is part of output. Circuit preserves a provider's explicit `tokens` count. Otherwise it adds input and output when both are present. A missing count stays unknown. Use zero only when the provider reports zero. The existing input and output prices still apply to the full counts.

For Chat Completions, Circuit reads prompt and completion counts and their cached and reasoning details. For Anthropic, input includes uncached input, cache creation and cache reads. Only reads contribute to `cachedTokens`. The AI SDK adapter reads the input and output totals, cache reads and reasoning counts. Custom providers can pass these same fields through `parse(text, { usage })`.

## When the provider is down

A model server that's down or overloaded isn't the agent's fault, so it shouldn't count against the pass rate. Circuit treats these as infrastructure errors and [retries](/guide/trials#retries) them: Node's `fetch failed`, network codes such as `ECONNREFUSED`, and errors from a model call that carry an HTTP 429 or 5xx `status` or `statusCode`, anywhere in the `cause` chain.

The HTTP part applies by default only to calls that go through Circuit, such as `chat.completions.create` or `messages.create` on a wrapped client, or `context.callModel`. The same status on any other error is the agent's failure, because an app may use 502 for a reply it can't use. If your agent calls the provider directly, tell Circuit which errors are outages:

```ts
import OpenAI from 'openai';
import { defineAdapter, isTransportFailure } from 'circuit-cli';

const agent = defineAdapter({
  name: 'support',
  capabilities: { tools: 'unavailable', models: 'unavailable', live: true },
  // Decides for the provider's errors, and leaves every other error to the default.
  isInfrastructure: (error) => (error instanceof OpenAI.APIError ? isTransportFailure(error) : undefined),
  execute: (question: string) => supportAgent(question),
});
```

If your app doesn't use these statuses for its own errors, you can set `isInfrastructure: isTransportFailure`. It's the broad option: any HTTP 429 or 5xx counts, wherever it was thrown.

`isInfrastructure` has three answers:

| Returns | The error is |
| --- | --- |
| `true` | an outage |
| `false` | the agent's failure, also a network failure or an `InfrastructureError` |
| `undefined` | whatever the rules above say |

So return `false` only when you know the agent is at fault. If your app's model call throws 502 for a reply it can't use, say so for that error alone:

```ts
import { defineModelCall } from 'circuit-cli';

class BadReply extends Error {
  status = 502;
}

const summarize = defineModelCall<string>({
  name: 'summarize',
  call: async (prompt, signal) => {
    const reply = await provider(prompt, signal);
    if (!usable(reply)) throw new BadReply('The reply has no summary');
    return reply;
  },
  isInfrastructure: (error) => (error instanceof BadReply ? false : undefined),
});
```

An error from `parse` is already the agent's failure, so it needs no rule.

A provider that turns an HTTP error into a plain `Error('HTTP 503')` hides the cause. Throw an `InfrastructureError` instead, or keep the original error as `cause`:

```ts
if (!response.ok) {
  const error = new Error('Ollama returned ' + response.status);
  throw response.status >= 500 ? new InfrastructureError(error.message) : error;
}
```

## Running against one local model

`concurrency` limits trials within one test, but Vitest still runs test files in parallel workers. With a single local GPU or a rate-limited provider, those workers queue for the same model, and latency, P95 and baseline checks measure the queue instead of the agent. Run files one at a time:

```ts [circuit.config.ts]
export default defineConfig({ fileConcurrency: 1 });
```

or with `circuit test --file-concurrency 1`.

Do the same for a baseline that has latency checks, and compare it with runs that use the same setting.

## Loading `.env`

Live tests usually need provider settings such as a model name or API key. Load them from a dotenv file with `--env-file`:

```json [package.json]
{
  "scripts": {
    "test:agents": "circuit test --env-file .env"
  }
}
```

Variables already in the environment win. Add any secret values to [`redaction.secrets`](/guide/redaction) so they never reach saved records.

## Locking live mode off

In CI or shared environments, forbid live calls entirely:

```ts [circuit.config.ts]
export default defineConfig({ allowLive: false });
```

`allowLive: false` can't be overridden by a test, a suite or a CLI flag. A run that asks for live mode throws `Live dependencies are disabled by configuration.`

## Recommendations

- Put live tests in their own files or Vitest [project](https://vitest.dev/guide/projects) and run them on a schedule, not on every push.
- Set `fileConcurrency: 1` when every test calls the same local model.
- Always set a `testBudget.cost`.
- Keep `tools.forbid` on anything destructive, even in live mode.
- Read keys from environment variables and add them to [`redaction.secrets`](/guide/redaction).
