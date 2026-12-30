---
description: Every circuit.config.ts option, its default, and how layers combine.
---

# Configuration

Configuration is optional. When present, it lives in `circuit.config.ts` at your project root.

```ts [circuit.config.ts]
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  include: ['tests/**/*.circuit.test.ts'],
  allowLive: false,
  trials: 3,
  budget: { modelCalls: 8 },
  redaction: { keys: ['customerEmail'] },
});
```

`defineConfig` validates the object strictly: unknown keys and invalid values are errors. Run `npx circuit init` to create a starter file, or pass `--circuit-config <path>` to load another one.

## Options

### Discovery

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `include` | `string[]` | `[]` (Vitest's defaults) | Test file globs |
| `exclude` | `string[]` | `[]` (Vitest's defaults) | Globs to skip |

### Execution

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `'mock' \| 'live'` | `'mock'` | Dependency mode. See [Live mode](/guide/live-mode). |
| `allowLive` | `boolean` | `true` | `false` forbids live mode at every layer |
| `timeout` | `number` | `5000` | Per-execution timeout, ms. Positive integer. |
| `trialTimeout` | `number` | `300000` | Limit for a whole trial, ms: setup, every run and every judge call. The default is `timeout` plus 500 when that is longer. See [Trial limit](/guide/budgets#trial-limit). |

### Trials

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `trials` | `number` | `1` | Trials per test. Positive integer. |
| `minPassRate` | `number` | `1` | Required pass rate, `0` to `1` |
| `concurrency` | `number` | `1` | Trials of one test run at once |
| `fileConcurrency` | `number` | Vitest's default | Test files run at once, across Vitest workers. Set `1` when tests share one local model or a rate-limited provider. Run-wide: set it in the config file or with `--file-concurrency`; setting it in `suiteTest` or test options is an error. It isn't part of a test's `configHash`, so baselines still compare. |
| `retries` | `number` | `0` | Retries per trial for infrastructure errors: `InfrastructureError` and outages such as a refused connection or an HTTP 429 or 5xx from a model call |
| `strictScripts` | `boolean` | off | Fail a trial that would pass with [scripted replies left over](/guide/scripting-models#unused-replies) |

### Budgets

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `budget` | `{ modelCalls?, cost? }` | `{}` | Limits for each execution |
| `testBudget` | `{ modelCalls?, cost? }` | `{}` | Limits across all trials and retries of a test |
| `runBudget` | `{ modelCalls?, cost? }` | `{}` | Limits across the whole CLI run, every worker included. Project config only. See [Run budgets](/guide/budgets#run-budgets). |

See [Budgets and timeouts](/guide/budgets).

### Evidence

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `artifacts` | `'on-failure' \| 'always' \| 'never'` | `'on-failure'` | When to keep records and attached files on disk |
| `directory` | `string` | `'.circuit'` | Where Circuit writes records (`runs/`), attached files (`attachments/`) and `baselines/` |
| `redaction` | `{ keys?: string[], secrets?: string[] }` | `{}` | Extra [redaction](/guide/redaction) rules |
| `evaluation` | `boolean` | `true` | `false` forbids evaluator calls at every layer |
| `state` | `{ ignore?: string[] }` | `{}` | State paths that [trace diffs](/guide/fixtures#checking-the-record-not-just-the-trace) leave out, such as `order.updatedAt` or `order.items.*.id`. Paths split on `.`, so entry names and keys that contain a dot can't be targeted. Set at project scope only |

### Reporting

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `reporters` | `('terminal' \| 'json' \| 'junit')[]` | `['terminal']` | What is printed: one of these, unless the others have a file. See [Reporters](/reference/cli#reporters). |
| `baselineChecks` | object | none | Project-wide regression rules. See [CI and baselines](/guide/ci#regression-checks). |

## Precedence

Settings are resolved from five layers. Later layers win.

```txt
defaults → circuit.config.ts → suiteTest(options) → test options → CLI flags
```

Three kinds of setting merge instead of overriding:

| Setting | Rule |
| --- | --- |
| `budget`, `testBudget` | Each limit takes the **tightest** value from any layer |
| `allowLive`, `evaluation` | Once `false`, stays `false` |
| `redaction` | `keys` and `secrets` **accumulate** |

CLI flags win even over a value a test sets itself, so `--trials 10` also runs a test that pins `trials: 1` ten times. The terminal report flags each such test (`CLI trials 10 replaced the test's 1`), and the JSON report lists them under `cliOverrides`.

Some settings apply to the whole CLI run. Circuit rejects `include`, `exclude`, `reporters`, `baselineChecks`, `runBudget`, `fileConcurrency` and `state` in `suiteTest` or test options. Set them in the project config. You can also pass `--reporter` and `--file-concurrency` on the command line. A test can set its own `directory` for its records and attached files, but baselines are always in the project's.

## Settings that a comparison watches

A comparison with a [baseline](/guide/ci#baselines) warns that the configuration changed when one of these differs for a test: `mode`, `trials`, `minPassRate`, `timeout`, `trialTimeout`, `retries`, `concurrency`, `strictScripts`, `evaluation`, `budget`, `testBudget`, `runBudget` and `redaction.keys`. The comparison also accounts for changes to the effective `mode`, `timeout` and `budget` passed to individual `run` calls.

## Per-suite and per-test options

`suiteTest(options)` returns a `test` function with defaults for every test registered through it:

```ts
import { suiteTest, expect } from 'circuit-cli';

const test = suiteTest({ trials: 5, budget: { modelCalls: 3 } });

test('inherits the suite settings', async ({ run }) => {
  // trials: 5, modelCalls ≤ 3
});

test('tightens them', { trials: 10, budget: { modelCalls: 2 } }, async ({ run }) => {
  // trials: 10, modelCalls ≤ 2
});
```

The returned function also has `skip`, `only`, `concurrent`, `each`, `for` and `todo`, like Vitest's `test`.

Individual tests can set execution and trial options (except `fileConcurrency`), `budget`, `testBudget`, `artifacts`, `directory`, `redaction` and `evaluation`. They also accept the following options.

| Option | Description |
| --- | --- |
| `caseId` | Stable identity for [baselines](/guide/ci) |
| `fixture` | Data hashed into the fixture fingerprint |
| `metadata` | Extra provenance for every record in the test |
| `evaluator` | Default evaluator for `toMeetCriterion`, such as an [AI judge](/guide/judges) |
| `task` | What the test asks the agent to do. Judges get it with each `toMeetCriterion`. See [The task under test](/guide/judges#the-task-under-test). |
| `setup(env)` | Per-trial setup. See [Fixtures](/guide/fixtures#setup). |

A numeric third argument sets `timeout`, the limit of each execution: `test(name, fn, 10_000)`. In Vitest it limits the whole test. Use `trialTimeout` for that.
