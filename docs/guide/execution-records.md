---
description: What an execution record contains, and how to save, store and load records.
---

# Execution records

Every run produces an **execution record**: a frozen, validated, JSON-serializable trace. Circuit freezes it *before* your assertions run, so nothing in a test can alter the evidence.

## Anatomy

```json
{
  "schemaVersion": 2,
  "id": "4f0c…",
  "testId": "9a1e…",
  "trialId": "b27d…",
  "trial": 1,
  "turnId": null,
  "mode": "mock",
  "status": "completed",
  "input": "ORD-1",
  "inputAvailable": true,
  "output": "Refunded",
  "outputAvailable": true,
  "startedAt": "2026-12-15T03:40:00.000Z",
  "finishedAt": "2026-12-15T03:40:00.008Z",
  "coverage": { "output": "complete", "tools": "complete", "models": "unavailable", "…": "…" },
  "metrics": { "durationMs": 8.2, "toolCalls": 2, "modelCalls": null, "tokens": null, "cost": null },
  "provenance": { "adapter": "refunds", "framework": "1.0.0", "gitCommit": "d509cbb…", "gitDirty": false, "redacted": false, "…": "…" },
  "events": [
    { "type": "agent.started", "sequence": 1, "…": "…" },
    { "type": "tool.requested", "name": "getOrder", "input": { "orderId": "ORD-1" }, "…": "…" },
    { "type": "tool.started", "name": "getOrder", "…": "…" },
    { "type": "tool.succeeded", "name": "getOrder", "result": { "eligible": true }, "…": "…" },
    "…"
  ]
}
```

The full shape is in the [execution schema reference](/reference/execution-schema).

### Status vs. verdict

`status` describes the **execution**: `completed`, `failed`, `cancelled` or `timed_out`. The test's **verdict** (pass, fail, inconclusive, error) is separate. A completed execution can fail its assertions; a failed execution can be exactly what a test expects.

### Linked IDs

Every event carries `id`, `runId`, `sequence`, `turnId` and `parentId`. Tool and model events also carry an `operationId` that ties `requested`, `started` and the outcome together. Together they let you reconstruct exactly which model response triggered which tool call.

### Metadata

`provenance` holds the framework version, adapter name and capabilities, and whatever is known about the run: application version, Git commit, whether files differed from it, and lockfile hash (when run through the CLI), test and fixture hashes, requested model, sampling settings, tool definitions and seed. Unknown fields are `null`. Add your own with the `metadata` option on a test or run.

## Plain JSON only

Inputs, outputs and tool payloads must be plain JSON data. Circuit rejects:

- cycles and sparse arrays
- class instances, proxies and functions
- hidden or accessor properties
- symbols, `bigint`, `undefined`, `-0`, `NaN` and `Infinity`

This guarantees a record means the same thing after a round-trip through disk.

Circuit never runs an accessor to see what it returns, because that could do anything. So a value with a hidden one is refused, although it looks like plain data when you print it. A JSON Schema from Zod is an example: `z.toJSONSchema` adds a hidden `~standard`, and recording it gives `hidden property or accessor ~standard`. Copy its visible properties:

```ts
const schema = { ...z.toJSONSchema(Decision) };
await context.callModel({ question, schema });
```

::: details Edge cases
- An agent that returns nothing completes with `outputAvailable: false`.
- Invalid input produces a failed record with `inputAvailable: false`.
- `ExecutionError.execution` holds the failed record, including the serialized error and every event captured before the failure.
:::

## Artifacts on disk

The `artifacts` setting controls which records Circuit writes to `.circuit/runs/` (or `runs/` in your configured `directory`):

| Value | Behavior |
| --- | --- |
| `on-failure` | **Default.** Keeps records in memory during the attempt, then writes `<run-id>.json` after cleanup if the attempt did not pass |
| `always` | Writes each record as soon as it's captured, and keeps it |
| `never` | Writes nothing |

### Attaching files

Call `attach` to keep a file with the evidence, such as a log or a screenshot:

```ts
test('exports the invoice', async ({ run, attach }) => {
  await run(agent, { input: 'Export invoice 7' });
  await attach('out/invoice-7.pdf');
  // …
});
```

`attach` copies the file as it is at that moment to `.circuit/attachments/<trial ID>/` and leaves the original alone. The report lists the copy under `artifacts`. The `artifacts` setting applies as for records: with `on-failure`, Circuit deletes its copy when the attempt passes, and with `never` it makes none. It also works in an `onCleanup` callback, for example for the log of a server that you stop there. A missing file or a folder is an error. Attached files are **not** [redacted](/guide/redaction).

You can also push a path to the trial's `artifacts` list, which only lists it in the report. Circuit never deletes a file that it didn't make.

Records are always [redacted](/guide/redaction). The terminal reporter prints artifact paths for failing tests, and so does JUnit. The JSON report embeds the redacted evidence.

::: tip
Add `.circuit/` to your `.gitignore`. If you commit [baselines](/guide/ci), ignore `.circuit/runs/` and `.circuit/attachments/` instead.
:::

## Saving and loading

All of these live in `circuit-cli/evidence`.

```ts
import { saveExecution, storeExecution, loadExecution, loadExecutions } from 'circuit-cli/evidence';

await saveExecution(record, 'review/refund.json');
await saveExecution(record, 'review/refund.jsonl');
const path = await storeExecution(record);

const one = await loadExecution('review/refund.json');
const many = await loadExecutions('review/runs.jsonl');
```

| Function | Behavior |
| --- | --- |
| `saveExecution(record, path, redaction?)` | Creates a new file and refuses to overwrite. A `.jsonl` path writes one compact line. |
| `storeExecution(record, directory?, redaction?)` | Names the file after the record ID, in `.circuit/runs` by default, and returns the path |
| `loadExecution(path)` | Loads exactly one record |
| `loadExecutions(path)` | Loads every record in a JSON or JSONL file |

`storeExecution` only accepts IDs of ASCII letters, digits, underscores and hyphens, and refuses Windows device names like `CON`, `NUL` and `COM1`. For imported records with other IDs, use `saveExecution` with an explicit path.

### Validation

Loading validates and freezes. Circuit rejects unknown schema versions, corrupt metrics, invalid lifecycle sequences and dangling event references.

::: warning
Validation checks that a file is *consistent*. It can't prove who created it. Treat records from untrusted sources accordingly.
:::
