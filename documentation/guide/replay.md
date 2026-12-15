---
description: Re-check saved execution records without re-running the agent.
---

# Replay

Replay runs new checks against saved evidence. The agent and its dependencies never start, so it's instant, free and deterministic. Use it to:

- add a new policy check and run it against last week's failures
- debug a CI failure locally from its artifact
- audit production traces you've exported as records

## From the CLI

```sh
npx circuit inspect .circuit/4f0c….json
npx circuit replay .circuit/4f0c….json --check checks/policy.mjs
```

`inspect` prints the redacted record. `replay` loads every record in the file, runs the check against each, and prints one JSON line per record:

```json
{"id":"4f0c…","mode":"replay","verdict":"pass"}
```

The process exits with the usual [exit codes](/reference/errors#exit-codes).

## Writing a check

A check is an ES module whose default export receives a frozen record with `mode: 'replay'`.

```js [checks/policy.mjs]
import assert from 'node:assert/strict';

export default function check(record) {
  assert.equal(record.status, 'completed');
  assert.equal(record.outputAvailable, true);

  const refunds = record.events.filter((e) => e.type === 'tool.succeeded' && e.name === 'issueRefund');
  assert.ok(refunds.length <= 1, 'refunded more than once');
}
```

A check can:

| Do this | Verdict |
| --- | --- |
| Return nothing or `true` | `pass` |
| Return `false` | `fail` |
| Throw an assertion error | `fail` |
| Throw `InconclusiveError` | `inconclusive` |
| Throw anything else | `error` |
| Return `{ verdict: 'pass' \| 'fail' \| 'inconclusive' \| 'error', … }` | that verdict |

The last form means you can return an [evaluator](/guide/evaluation) finding directly.

::: danger Trusted code only
Check modules run as ordinary Node code with full access to your machine. Only replay with checks you trust.
:::

## In code

```ts
import { loadExecution, replay, replayExecution } from 'circuit-cli/evidence';

const record = await loadExecution('.circuit/4f0c….json');

const asReplay = replayExecution(record);          // mode: 'replay', provenance.replayOf set
const ok = await replay(record, (r) => r.metrics.toolCalls! <= 3); // returns the check's result
```

The original file and record are never modified.
