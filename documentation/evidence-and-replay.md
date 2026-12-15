# Evidence and replay

[← Docs home](README.md)

Every run produces a frozen **execution record** (schema v2) before any assertion sees it. You can save it, inspect it, replay new checks against it and share a redacted copy.

## What a record contains

- **Status**: `completed`, `failed`, `cancelled` or `timed-out`. This is separate from the test verdict.
- **Events**: tool, model, message, memory and output events, linked by test, trial, run, turn, parent and operation IDs.
- **Metadata**: framework version, application and agent settings, Git revision and lockfile hash (when run through the CLI), fixture and test hashes, tool definitions and model usage. Unavailable fields are `null`. Add your own with `metadata`.

Inputs and outputs must be plain JSON. Circuit rejects cycles, sparse arrays, hidden or accessor properties, class instances, proxies, functions, symbols, bigint, negative zero, non-finite numbers and `undefined`.

A `void` return completes with `outputAvailable: false`. Invalid input leaves a failed record with `inputAvailable: false`. `ExecutionError.execution` holds the serialized cause and every captured event.

## Artifacts

The `artifacts` setting controls what's written to disk under `.circuit/` (or `directory`):

| Value                  | Behavior                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `on-failure` (default) | Writes `.circuit/<run-id>.json` before returning to test code, then deletes it after cleanup if the attempt passed |
| `always`               | Keeps every record                                                                                                 |
| `never`                | Writes no files                                                                                                    |

Machine reports (JSON, JUnit) always contain redacted trial evidence.

## Saving and loading

```ts
import { saveExecution, storeExecution, loadExecution, loadExecutions } from 'circuit-cli/evidence';

await saveExecution(record, 'review/refund.json'); // rejects an existing path
await saveExecution(record, 'review/runs.jsonl'); // one compact record + newline
const path = await storeExecution(record, '.circuit'); // filename from the execution ID

const one = await loadExecution('review/refund.json');
const many = await loadExecutions('review/runs.jsonl');
```

`storeExecution` needs IDs made of ASCII letters, digits, underscores and hyphens, and rejects Windows device names such as `CON`, `NUL` and `COM1`. For imported records with other IDs, use `saveExecution` with an explicit path.

Loading validates and freezes the record. Unknown schema versions, corrupt metrics, invalid lifecycle events and dangling references are rejected. Validation checks consistency; it can't prove who created a file.

## Inspect and replay from the CLI

```sh
npx circuit inspect .circuit/run-id.json
npx circuit replay .circuit/run-id.json --check checks/policy.mjs
```

A check module's default export receives a frozen record with `mode: 'replay'`. It can throw an assertion error, return a boolean, or return a structured evaluator verdict.

```js
// checks/policy.mjs
import assert from 'node:assert/strict';

export default function check(record) {
  assert.equal(record.status, 'completed');
  assert.equal(record.outputAvailable, true);
}
```

Replay never starts the agent or its dependencies, and the original file is left unchanged. Check modules run as ordinary Node code, so only use trusted ones.

In code, use `replayExecution(record)` or `replay(record, check)` from `circuit-cli/evidence`.

## Redaction

Circuit masks common credential fields, Basic and Bearer credentials, selected provider token formats and credential assignments in strings. Add application-specific rules in `circuit.config.ts`:

```ts
export default defineConfig({
  redaction: {
    keys: ['customerEmail'], // property names, case-insensitive; values are masked
    secrets: ['customer-42'], // literal text, case-sensitive; masked in strings and keys
  },
});
```

With that secret, `{ "customer-42": "ticket for customer-42" }` becomes `{ "[REDACTED]": "ticket for [REDACTED]" }`. Overlapping matches are masked across their full span. If two keys would collide after masking, redaction throws before anything is written or sent to an evaluator.

The CLI and test fixtures apply configured rules automatically. Standalone helpers need the options passed explicitly:

```ts
import { safeEvidence, redact, saveExecution } from 'circuit-cli/evidence';

const options = { keys: ['customerEmail'], secrets: ['customer-42'] };
await saveExecution(safeEvidence(record, options), 'review.json');
const cleaned = redact(someJson, options);
```

Redacted records are re-validated and marked with `provenance.redacted`.

> **Review before sharing.** Free text, derived secrets, application logs and values your code sends directly can escape these rules. Avoid custom keys that collide with structural fields such as `id`.
