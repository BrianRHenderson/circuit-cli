---
description: Re-check saved execution records without re-running the agent.
---

# Replay

Replay runs new checks against saved evidence without starting the agent. The check itself can still call external services. Use replay to:

- add a new policy check and run it against last week's failures
- debug a CI failure locally from its artifact
- audit production traces you've exported as records

## From the CLI

```sh
npx circuit inspect .circuit/runs/4f0c….json
npx circuit replay .circuit/runs/4f0c….json --check checks/policy.mjs
```

`inspect` prints the redacted record. For a single file, `replay` validates all records before running any checks. A malformed record or duplicate execution ID stops the file. Blank JSONL lines are skipped.

For a single file without `--reporter json`, Circuit prints one JSON line to stdout for each valid, serializable result. If a check throws or returns an invalid result, Circuit writes the error to stderr and continues with the next record. A passing check that returns nothing produces this line:

```json
{"id":"4f0c…","mode":"replay","verdict":"pass"}
```

The process exits with the usual [exit codes](/reference/errors#exit-codes).

## Replaying a directory

Pass a directory to replay every JSON and JSONL artifact under it, including nested directories. This is the quickest way to run a new check against a whole folder of CI artifacts.

```sh
npx circuit replay .circuit --check checks/policy.mjs --reporter json
```

- Files are processed in sorted relative-path order, so output is stable across machines.
- Symbolic links and files that aren't `.json` or `.jsonl` are skipped. So are the `baselines/` and `attachments/` folders beside a `runs/` folder, as in `.circuit/`: they hold no records.
- A malformed file or line becomes an `error` result for that row. Every other valid record is still checked.
- An empty directory is an error.
- Without `--reporter json`, Circuit prints each row as one JSON line on stdout, including errors from malformed records and failed checks.

With `--reporter json`, the command prints one envelope instead of one line per record:

```json
{
  "results": [
    { "source": "nightly/a.jsonl", "line": 1, "id": "4f0c…", "mode": "replay", "verdict": "pass" },
    { "source": "nightly/a.jsonl", "line": 2, "verdict": "error", "error": "…" }
  ],
  "counts": { "pass": 1, "fail": 0, "inconclusive": 0, "error": 1 },
  "exitCode": 2
}
```

`source` is the path relative to the directory. For a single file, `--reporter json` uses the supplied file path and includes check errors alongside successful results. In both modes, JSONL line numbers start at 1 and include blank lines. Sources and messages are [redacted](/guide/redaction) with your project rules.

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

const record = await loadExecution('.circuit/runs/4f0c….json');

const asReplay = replayExecution(record);          // mode: 'replay', provenance.replayOf set
const ok = await replay(record, (r) => r.metrics.toolCalls! <= 3); // returns the check's result
```

The original file and record are never modified.

## Comparing two traces

`circuit diff` compares two saved executions and tells you what changed, without re-running anything. Use it to check that a refactor kept the agent's behavior, or to see exactly how a failing run differs from a passing one.

```sh
npx circuit diff .circuit/runs/before.json .circuit/runs/after.json
```

Each file must hold exactly one execution. The command prints JSON:

```json
{
  "verdict": "fail",
  "findings": [
    {
      "path": "operations.layer1.model.usage.tokens",
      "kind": "difference",
      "left": 120,
      "right": 168
    }
  ]
}
```

| Verdict | Meaning | Exit code |
| --- | --- | --- |
| `pass` | No difference in anything that the records hold. A `note` finding names what neither could observe | `0` |
| `fail` | At least one confirmed `difference` | `1` |
| `inconclusive` | No confirmed difference, but some evidence couldn't be compared | `3` |
| | An artifact is missing, invalid or holds more than one record | `2` |

A confirmed change takes precedence over uncertainty.

### What's compared

Circuit compares the execution's input, then pairs tool and model operations between the two traces, layer by layer with nested calls kept under their parent. For each pair it compares the input, status, result, error and usage. Messages, memory reads and writes, and intermediate outputs are compared in order (`events.messages.0.content`), and one that moved from before a call to after it is a difference (`events.memory.0.position`). Then it compares the execution's status, output and error, and last its [state](/guide/fixtures#checking-the-record-not-just-the-trace), entry by entry (`state.customer.address`), leaving out the paths in `state.ignore`. Finding paths name the layer and operation, such as `operations.layer0.getOrder.input` for a tool or `operations.layer1.model.usage.tokens` for a model call.

It ignores what's expected to differ between runs:

- regenerated IDs and timestamps
- the completion order of overlapping, independent calls

It reports an `unknown` finding, with a `reason`, when it can't be sure:

- the two records have different tool, model, usage, message or memory [coverage](/guide/concepts#coverage), or a different number of calls or messages while coverage is incomplete
- evidence is unavailable or [redacted](/guide/redaction)
- repeated calls can't be paired unambiguously

The same incomplete coverage in both records is a `note` and doesn't change the verdict. Two records of a plain function can therefore pass, although neither shows which tools it called.

Project `redaction` rules apply to the output, as for other artifact commands.
