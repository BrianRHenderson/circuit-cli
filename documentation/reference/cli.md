---
description: Every circuit command and flag.
---

# CLI

```sh
circuit <command> [files] [options]
```

Run it with `npx circuit`, or from a `package.json` script:

```json
{
  "scripts": {
    "test:agents": "circuit test",
    "test:agents:watch": "circuit test --watch"
  }
}
```

## Commands

### `circuit test`

Runs tests. This is the default when no command is given.

```sh
npx circuit test
npx circuit test tests/refunds.circuit.test.ts
npx circuit test -t "refund" --trials 10
```

### `circuit list`

Lists the tests that would run, without running them.

```sh
npx circuit list -t refund
npx circuit list --reporter json
```

With `--reporter json`, prints an array of `{ "file", "name" }` objects, each field redacted. An empty selection exits with `2`.

### `circuit inspect <file>`

Prints the redacted records in a JSON or JSONL file.

```sh
npx circuit inspect .circuit/4f0c….json
```

### `circuit replay <file> --check <module>`

Runs a check module against saved records. See [Replay](/guide/replay).

```sh
npx circuit replay .circuit/4f0c….json --check checks/policy.mjs
```

### `circuit init`

Creates a minimal `circuit.config.ts`. It never overwrites an existing file.

### `circuit help`

Prints a usage summary.

## Options

These apply to `test` and `list`. CLI flags take precedence over every config layer.

| Flag | Config key | Description |
| --- | --- | --- |
| `-t <pattern>` | | Only tests whose name matches the pattern |
| `--watch` | | Re-run on file changes. Press `q` or Ctrl+C to stop. |
| `--project <name>` | | Run one Vitest project |
| `--mode <mock\|live>` | `mode` | Dependency mode |
| `--trials <n>` | `trials` | Trials per test |
| `--min-pass-rate <0-1>` | `minPassRate` | Required pass rate |
| `--timeout <ms>` | `timeout` | Per-execution timeout |
| `--concurrency <n>` | `concurrency` | Trials at once |
| `--retries <n>` | `retries` | Retries for infrastructure errors |
| `--reporter <list>` | `reporters` | Comma-separated: `terminal`, `json`, `junit` |
| `--outputFile <path>` | | Write the machine reporter's output to a file. Also `--output-file`. |
| `--save-baseline <name>` | | Save this run as a [baseline](/guide/ci#baselines) |
| `--compare <name>` | | Compare with a saved baseline |
| `--circuit-config <path>` | | Load config from this file instead of `circuit.config.ts` |

Other Vitest CLI options are passed through to Vitest.

## Reporters

| Reporter | Output |
| --- | --- |
| `terminal` | Verdict, location, pass counts, metrics, failed requirements, relevant events and artifact paths for each test |
| `json` | The full run report: every case, trial and attempt, findings, metrics and any baseline comparison |
| `junit` | JUnit XML. Inconclusive tests are `<skipped type="inconclusive">`; trial details go in `<system-out>`. |

`--outputFile` requires exactly one of `json` or `junit`. `terminal` can be combined with it:

```sh
npx circuit test --reporter terminal,junit --outputFile reports/circuit.xml
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Everything passed |
| `1` | An assertion failed |
| `2` | Infrastructure or execution error, including an empty test selection |
| `3` | At least one result was inconclusive |

With mixed results, the code with the highest precedence wins: `2`, then `1`, then `3`, then `0`.
