---
description: The ideas behind Circuit. Execution records, adapters, coverage, modes and verdicts.
---

# Core concepts

Circuit is small, but it is opinionated about evidence. Five ideas explain almost everything it does.

## Execution records

Every call to `run` produces an **execution record**: a frozen, JSON-serializable trace of one agent run.

```ts
const record = await run(agent, { input: 'ORD-1' });

record.status;          // 'completed' | 'failed' | 'cancelled' | 'timed_out'
record.output;          // what the agent returned
record.events;          // tool, model, message, memory and output events
record.metrics;         // durationMs, toolCalls, modelCalls, steps, tokens, cost
record.coverage;        // how much of each kind of activity was observable
record.state;           // values the test read after the run, if run() was given `state`
```

Matchers read the record, not your agent. That means you can save a record, reload it later, and run the same checks against it. The trace is what the agent and its tools reported; to check what actually changed, [read state after the run](/guide/fixtures#checking-the-record-not-just-the-trace). See [Execution records](/guide/execution-records).

## Adapters

An **adapter** tells Circuit how to run your agent and what it can observe. It has a name, a set of declared capabilities, and an `execute` function that receives the input and an execution context.

```ts
const agent = defineAdapter<Input, Output>({
  name: 'support',
  capabilities: { tools: 'complete', models: 'complete', interceptTools: true, interceptModels: true },
  async execute(input, context) {
    // use context.callTool and context.callModel
  },
});
```

When your agent calls `context.callTool(...)` instead of the tool directly, Circuit can record it, mock it, block it and budget it. A plain function also works as an agent, but Circuit can only see its input, output and timing. See [Running agents](/guide/running-agents).

## Coverage

Capabilities declare **coverage** for each kind of activity: `complete`, `partial` or `unavailable`.

Coverage matters most for claims of *absence*. "The agent never called `issueRefund`" is only provable if every tool call went through the context. If the adapter declares `tools: 'partial'`, Circuit can't prove a negative, so it won't pretend to.

::: warning Declarations are trusted
Circuit relies on adapters to declare coverage accurately. A direct SDK call, a raw `fetch` or a database write outside the context is invisible to Circuit. If you declare `complete`, make sure it is.
:::

## Modes

Every run is in one of two modes:

| Mode | Tools | Model |
| --- | --- | --- |
| `mock` (default) | Only registered mocks run. Anything else is blocked. | Only scripted responses. An exhausted script fails. |
| `live` | Handlers registered with `tools.intercept` run. | A connected provider runs. |

Live mode is opt-in at several levels and can be locked off with `allowLive: false`. See [Live mode](/guide/live-mode).

A third mode, `replay`, marks records loaded from disk and re-checked. See [Replay](/guide/replay).

## Verdicts

A Circuit test ends in one of four verdicts:

| Verdict | Meaning | Exit code |
| --- | --- | --- |
| **pass** | Every check held, with enough evidence | `0` |
| **fail** | A check was violated | `1` |
| **inconclusive** | The evidence couldn't decide a check | `3` |
| **error** | Infrastructure or execution broke | `2` |

**Inconclusive** is the important one. If an adapter only partially observes tools and you assert `not.toHaveCalledTool('issueRefund')`, Circuit throws `InconclusiveError` instead of passing. A false pass on a safety check is worse than no check at all.

The message says what couldn't be proven, why, and what to change:

```txt
INCONCLUSIVE: Can't prove that "tool issueRefund to have been called" is false: this agent is a plain function, so Circuit can't see its tool calls.
  Wrap it with defineAdapter and route tool calls through context.callTool.
  https://brianrhenderson.github.io/circuit-cli/guide/running-agents#adapters
```

Observed violations are always decisive: if `issueRefund` appears in the trace, the test fails regardless of coverage.

## Trials

Agents are nondeterministic, so a single run proves little. A test can run as many **trials** as you like, each with fresh mocks, a fresh recorder and fresh fixtures, and pass only if enough of them pass:

```ts
test('answers politely', { trials: 20, minPassRate: 0.95 }, async ({ run }) => {
  // runs 20 times
});
```

See [Trials and pass rates](/guide/trials).
