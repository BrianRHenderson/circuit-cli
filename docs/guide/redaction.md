---
description: Keep secrets and personal data out of saved records, reports and evaluator calls.
---

# Redaction

Records get saved to disk, attached to CI runs and sent to evaluators. Circuit redacts them on the way out.

## Built-in rules

With no configuration, Circuit masks:

- common credential field names, such as `password`, `apiKey` and `authorization`
- Basic and Bearer credentials in strings
- selected provider token formats
- credential assignments inside strings, such as `token=…`, and `apiKey: '…'` or `"apiKey":"…"` with the whole value in quotes. A built-in name can also start with `$`, as in `$password = '…'`

## Your rules

Add application-specific rules in `circuit.config.ts`:

```ts [circuit.config.ts]
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  redaction: {
    keys: ['customerEmail', 'phone'],
    secrets: ['customer-42', process.env.TEST_ACCOUNT_ID!],
  },
});
```

| Rule | Matches | Effect |
| --- | --- | --- |
| `keys` | Whole property names, **case-insensitive**, also inside strings that show a property as `name: 'value'` or `"name": value` | The property's value is replaced with `[REDACTED]` |
| `secrets` | Literal text, **case-sensitive**, in strings and in user-defined property names | The matching span is replaced with `[REDACTED]` |

```json
// before, with secrets: ['customer-42']
{ "customer-42": "ticket for customer-42" }

// after
{ "[REDACTED]": "ticket for [REDACTED]" }
```

Overlapping secret matches are masked across their full span, regardless of order. If masking would make two property names identical, redaction throws **before** writing evidence or calling an evaluator.

Rules accumulate across config layers. A test can add rules; it can't remove the project's.

## Where redaction applies

| Path | Redacted? |
| --- | --- |
| Records in `.circuit/runs/` | ✅ always |
| Files that a test [attaches](/guide/execution-records#attaching-files) | ❌ no, copied as they are |
| JSON and JUnit reports, `circuit list --reporter json` | ✅ always |
| `circuit inspect` and `circuit replay` output | ✅ always |
| `circuit report` pages | As in the JSON report they are made from. Nothing is added |
| Evidence sent to an evaluator | ✅ always |
| A test's [`task`](/guide/judges#the-task-under-test) sent to an evaluator | ✅ always |
| A judge's [instructions](/guide/judges#instructions) | ❌ no, sent as written |
| Records your test code holds in memory | ❌ no, so assertions see real values |
| Standalone helpers called outside tests | Only with options passed explicitly |

## Standalone helpers

```ts
import { safeEvidence, redact, saveExecution, evaluate } from 'circuit-cli/evidence';

const options = { keys: ['customerEmail'], secrets: ['customer-42'] };

await saveExecution(safeEvidence(record, options), 'review.json');
const cleaned = redact(anyJson, options);
await evaluate(record, 'Explains the deadline', evaluator, options);
```

Circuit also checks keys inside complete JSON objects and arrays encoded as strings, including tool arguments and tool results. If an object in that string repeats a key, Circuit masks the entire encoded value because parsing can hide the earlier value. If masking creates a duplicate key, Circuit throws.

Inside encoded JSON, a literal secret matching part of a number, boolean or `null` replaces that whole value with the string `"[REDACTED]"`. If a literal spans JSON syntax in the original text, for example across two properties, Circuit replaces the entire document with the JSON string `"[REDACTED]"`. This also applies when masking a shorter secret would hide the overlap, or when a literal still matches the rewritten JSON.

In other text, such as the message of a failed assertion, Circuit finds a property by its name and the quotes. A rule for `order` leaves `"purchase-order"` alone. Use explicit `secrets` for sensitive values embedded in prose or malformed JSON.

The [first difference](/guide/assertions#what-a-failed-check-shows) of a failed check is redacted before it is shown or compared with other trials. A rule for a property needs its name, so Circuit applies it to the whole path. It shows where the property is, and `[REDACTED]` for both values. Names below a masked property aren't shown.

A rule for keys also finds the fields of the report that explain a failure, such as `path`, `expected` or `unansweredCalls`. Circuit then leaves that explanation out. The verdict, the message and the exit code stay the same.

`safeEvidence` re-validates the redacted record and sets `provenance.redacted: true` when anything changed. Structural names and fixed values, such as event types like `model.responded`, are preserved so the record stays valid.

## Looking into a run

`console.log` in a test or an agent prints nothing, in passing and failing tests alike, and `--verbose` and `--silent=false` don't change that. What a program writes there is often a whole request, with its key, and Circuit can't redact it. Use what is redacted instead:

| To see | Use |
| --- | --- |
| What the agent did in a failed trial | The evidence file that the terminal names: `npx circuit inspect .circuit/runs/<id>.json` |
| The same for trials that passed | [`artifacts: 'always'`](/guide/execution-records#artifacts-on-disk) in the config |
| Every count, and the events of each trial that didn't pass | `--verbose` |
| A value of your own | Return it from the agent or a tool, read it with [`state`](/guide/fixtures#checking-the-record-not-just-the-trace), or record it with [`context.observe`](/guide/running-agents#the-execution-context) |

These go around redaction, so treat what they show as you would the secret itself:

- `process.stdout.write` and `process.stderr.write` are printed as they are. On stdout they also end up in front of a report that `--reporter json` prints, which then isn't valid JSON. Use `--output json=<path>` for a report that a script reads.
- A file that a test [attaches](/guide/execution-records#attaching-files) is copied without a change, and so is a log that your application writes itself.

## Sharing a report

A report has paths of the computer that wrote it. Redaction leaves them alone, because you need them to find a failure:

- `location` of each test, which is also in JUnit and on the HTML page, has the whole path of the file
- the `stack` of an error, in reports and records, has the paths of your code and its packages
- `artifacts` has the paths of the evidence files

They can name you, your employer or a project. Before you send a report to someone, make a copy and read it. Search it for your user name, the folder of the project and anything from your test data, and change that in the copy. Keep the original, which you need to open the evidence files.

The terminal shows the path of a test relative to the folder that you start Circuit in, so its text names less. A test outside that folder has its whole path. So has every test when you start from a short Windows name of the folder, such as `C:\Users\RUNNER~1`, because Circuit knows the files by the full one.

## Limits

::: warning Review before sharing
Redaction is a safety net, not a guarantee. These can still leak:

- free text that paraphrases a secret
- a value in text without its property name, as in the message and the difference of `expect(record.output.customerEmail).toBe(…)`, and an object or array in text after a sensitive name. List the value in `secrets`
- derived values, like a hash or a substring of a secret
- application logs and values your code sends outside the controlled path
:::

Avoid custom `keys` that collide with structural fields such as `id`.
