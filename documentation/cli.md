# CLI reference

[← Documentation home](README.md)

```
circuit <command> [options]
```

## Commands

| Command                                      | Description                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| `circuit test [files]`                       | Run tests. The default when no command is given.                                       |
| `circuit list [files]`                       | List selected tests without running them                                               |
| `circuit inspect <file>`                     | Print a redacted execution record                                                      |
| `circuit replay <file> --check <module.mjs>` | Run a check against saved evidence. See [Evidence and replay](evidence-and-replay.md). |
| `circuit init`                               | Create `circuit.config.ts`                                                             |
| `circuit help`                               | Print usage                                                                            |

## Options for `test` and `list`

| Flag                      | Description                                          |
| ------------------------- | ---------------------------------------------------- |
| `-t <pattern>`            | Only tests whose name matches the pattern            |
| `--watch`                 | Re-run on change. Press `q` or send SIGINT to stop.  |
| `--project <name>`        | Select a Vitest project                              |
| `--mode mock\|live`       | Dependency mode                                      |
| `--trials <n>`            | Trials per test                                      |
| `--min-pass-rate <0-1>`   | Required pass rate                                   |
| `--timeout <ms>`          | Per-execution timeout                                |
| `--concurrency <n>`       | Trials at once                                       |
| `--retries <n>`           | Infrastructure retries                               |
| `--reporter <list>`       | Comma-separated: `terminal`, `json`, `junit`         |
| `--outputFile <path>`     | Write the single machine reporter's output to a file |
| `--save-baseline <name>`  | Save this run as a named baseline                    |
| `--compare <name>`        | Compare with a saved baseline                        |
| `--circuit-config <path>` | Use a config file other than `circuit.config.ts`     |

Other Vitest CLI options are passed through.

## Examples

```sh
npx circuit list -t refund
npx circuit list -t refund --reporter json
npx circuit test examples/refunds.circuit.test.ts --watch
npx circuit test --project support --mode mock --trials 10 --min-pass-rate 0.9
npx circuit test --timeout 10000 --concurrency 2 --retries 1
npx circuit test --reporter json --outputFile reports/circuit.json
npx circuit test --reporter junit --outputFile reports/circuit.xml
npx circuit test --save-baseline candidate
npx circuit test --compare candidate
```

## Reporters

- **terminal**: case location, pass rate, metrics, failed requirements, relevant events and artifact paths.
- **json**: the full report, including every trial outcome and attempt.
- **junit**: trial outcomes and attempts in JUnit XML. Inconclusive tests are marked skipped with `type="inconclusive"`, and trial details go in `system-out`.

`list --reporter json` prints an array of `{ file, name }` objects, each field redacted.

`--outputFile` needs exactly one machine reporter (`json` or `junit`). Terminal output can run alongside it.

## Exit codes

| Code | Meaning                                                         |
| ---- | --------------------------------------------------------------- |
| `0`  | Everything passed                                               |
| `1`  | An assertion failed                                             |
| `2`  | Infrastructure or execution error, including an empty selection |
| `3`  | Inconclusive result                                             |

When outcomes are mixed, precedence is 2, then 1, then 3, then 0. `replay` uses the same codes.
