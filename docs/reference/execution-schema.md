---
description: The full schema v2 and v3 execution record and every event type.
---

# Execution schema

Execution records use **schema version 2 or 3** (3 when the record has state). Records are validated against this schema when created and when loaded. Unknown fields are rejected.

## Record

| Field | Type | Description |
| --- | --- | --- |
| `schemaVersion` | `2` or `3` | `3` when the record has `state`, `2` otherwise |
| `id` | `string` | Unique execution ID |
| `testId` | `string` | Stable test identity (`'standalone'` outside tests) |
| `trialId` | `string` | Unique trial ID |
| `trial` | `number` | Trial number, from 1 |
| `turnId` | `string \| null` | Conversation turn, if any |
| `mode` | `'mock' \| 'live' \| 'replay'` | |
| `status` | `'completed' \| 'failed' \| 'cancelled' \| 'timed_out'` | |
| `input` | JSON | Present when `inputAvailable` |
| `inputAvailable` | `boolean` | |
| `output` | JSON | Present when `outputAvailable` |
| `outputAvailable` | `boolean` | |
| `startedAt`, `finishedAt` | ISO 8601 string | |
| `error` | `{ name, message, stack? }` | Present on failure |
| `coverage` | object | See below |
| `metrics` | object | See below |
| `provenance` | object | See below |
| `events` | `AgentEvent[]` | At least one event |
| `state` | `StateEntry[]` | Present only when the run's `state` option read at least one value. See below. |

### `coverage`

Each of `output`, `tools`, `models`, `memory`, `messages` and `usage` is `'complete'`, `'partial'` or `'unavailable'`.

### `metrics`

| Field | Type | Description |
| --- | --- | --- |
| `durationMs` | `number` | Wall-clock duration |
| `toolCalls` | `number \| null` | Tool requests |
| `modelCalls` | `number \| null` | Model requests, including attempts a budget blocked |
| `inputTokens` | optional number | Input including cache reads and writes |
| `outputTokens` | optional number | Output including reasoning |
| `cachedTokens` | optional number | Input served from cache |
| `reasoningTokens` | optional number | Output spent on reasoning |
| `tokens` | `number \| null` | Total tokens, if every dispatched model call reported them |
| `cost` | `number \| null` | Total cost, if every dispatched model call reported it |

`null` means unknown, never zero.

### `provenance`

| Field | Description |
| --- | --- |
| `adapter` | Adapter name |
| `framework` | Circuit version |
| `source` | `'mock'` or `'live'` |
| `replayOf` | Original record ID, for replays |
| `capabilities` | The adapter's declared capabilities |
| `redacted` | Whether redaction changed anything |
| `application` | Your `package.json` version |
| `gitCommit` | `git rev-parse HEAD`, when run through the CLI |
| `gitDirty` | `true` when the repository had changed or new files that `.gitignore` doesn't cover, so the commit alone doesn't identify the code. Circuit's evidence folder doesn't count. Absent when unknown. |
| `lockHash` | Hash of `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock` or `bun.lock` |
| `testHash`, `fixtureHash` | Hashes of the test file and fixture |
| `agentHash`, `promptHash` | Supplied by adapters |
| `requestedModel`, `modelVersion` | Requested and provider-reported model |
| `sampling` | Numeric sampling settings, such as temperature |
| `tools`, `toolDefinitions` | Tool names and schemas |
| `seed` | Sampling seed |

Unknown values are `null`.

## Events

Every event has:

| Field | Description |
| --- | --- |
| `id` | Unique event ID |
| `runId` | The execution ID |
| `sequence` | Position in the run, from 1 |
| `timestamp` | ISO 8601 |
| `turnId` | Conversation turn, or `null` |
| `parentId` | The event that caused this one, or `null` |

Tool and model events add `operationId`, shared by every event of one call. Tool events add `name`.

### Agent lifecycle

| Type | Extra fields |
| --- | --- |
| `agent.started` | `input` |
| `agent.completed` | `result?` |
| `agent.failed` | `error` |

### Tools

| Type | Extra fields |
| --- | --- |
| `tool.requested` | `input` |
| `tool.started` | |
| `tool.succeeded` | `result` |
| `tool.failed` | `error` |
| `tool.cancelled` | `error` |
| `tool.blocked` | `error`. The tool was forbidden, unmocked, or had no live handler. |

### Model

| Type | Extra fields |
| --- | --- |
| `model.requested` | `input` |
| `model.responded` | `result: ModelResponse`, `usage` |
| `model.failed` | `error`, plus `dispatched: false` when Circuit knows the provider was never invoked. Older failures have no dispatch marker. |

### Observations

Recorded by adapters through `context.observe`:

| Type | Extra fields |
| --- | --- |
| `message` | `message: { role, content }` |
| `memory.read` | `name`, `result` |
| `memory.write` | `name`, `result` |
| `output` | `result` |

## State

Values the test read after the agent finished, through `run`'s [`state` option](/guide/fixtures#checking-the-record-not-just-the-trace). They sit beside `events`, not in it, because the agent didn't produce them.

| Field | Type | Description |
| --- | --- | --- |
| `id` | `string` | Unique across the record's events and state entries. Judges cite it like an event ID. |
| `name` | `string` | The key `state` returned it under. Unique within the record. |
| `observedAt` | ISO 8601 string | When it was read, no earlier than `finishedAt` |
| `value` | JSON | The value read. `undefined` is stored as `null`. |

Records with `state` are `schemaVersion: 3`, so Circuit 0.6.0 and older reject them as an unsupported version instead of failing on an unknown field. Records without state stay at version 2. Older strict readers only load version 2 records that lack the token usage fields (`inputTokens`, `outputTokens`, `cachedTokens`, `reasoningTokens`), the `dispatched: false` failure marker and `text` next to tool calls. Circuit 0.6.0 wrote state at version 2; newer versions still read those records.

## Types

```ts
type ModelResponse =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; name: string; input: Record<string, unknown> }
  | { type: 'tool_calls'; text?: string; calls: { name: string; input: Record<string, unknown> }[] };

// `text` can't be blank. In `tool_calls`, leave it out when the model wrote none.

type Usage = {
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  cost?: number;           // requires source
  source?: 'provider' | 'estimate';
  pricing?: string;        // required when source is 'estimate'
  model?: string;
  version?: string;
};

type Message = { role: 'user' | 'assistant' | 'system'; content: unknown };
```

## Extending the schema

Contributors adding fields: see the repository README's "Extending execution evidence" section. New arbitrary-data fields must be marked for redaction, or policy construction fails at load time.
