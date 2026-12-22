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
  budget: { steps: 8 },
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
| `isolation` | `'worker' \| 'process'` | `'worker'` | `'process'` runs test files in isolated Vitest forks |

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
| `budget` | `{ steps?, modelCalls?, cost? }` | `{}` | Limits for each execution |
| `testBudget` | `{ steps?, modelCalls?, cost? }` | `{}` | Limits across all trials and retries of a test |
| `runBudget` | `{ modelCalls?, cost?, agent?, evaluator?, enforcement?, maxAppeals? }` | `{}` | Limits across the whole CLI run, every worker included. Project config only. See [Run budgets](/guide/budgets#run-budgets). |

See [Budgets and timeouts](/guide/budgets).

### Evidence

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `artifacts` | `'on-failure' \| 'always' \| 'never'` | `'on-failure'` | When to keep records on disk |
| `directory` | `string` | `'.circuit'` | Where artifacts and baselines are written |
| `redaction` | `{ keys?: string[], secrets?: string[] }` | `{}` | Extra [redaction](/guide/redaction) rules |
| `evaluation` | `boolean` | `true` | `false` forbids evaluator calls at every layer |
| `state` | `{ ignore?: string[] }` | `{}` | State paths that [trace diffs and baselines](/guide/fixtures#checking-the-record-not-just-the-trace) leave out, such as `order.updatedAt` or `order.items.*.id`. Paths split on `.`, so entry names and keys that contain a dot can't be targeted. Set at project scope only |

### Judges

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `judges` | `string \| string[]` | `'judges/**/*.judge.ts'` | Where the CLI [finds judges](/guide/judges#how-the-cli-finds-judges) by name |
| `generator` | `{ provider, model, baseURL?, apiKeyEnv?, timeout? }` | none | The model [`circuit generate`](/guide/judge-tests#the-generator-model) uses. `provider` is `anthropic`, `openai` or `ollama`, or an alias (`claude`, `chatgpt`, `chat-gpt`), stored as the canonical name. There is no default. A custom `baseURL` disables the provider's default environment key. Setting `apiKeyEnv` explicitly sends that variable's value to the selected endpoint. `timeout` is milliseconds per call, default `120000`. |

### Reporting

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `reporters` | `('terminal' \| 'json' \| 'junit')[]` | `['terminal']` | Output formats. See [Reporters](/reference/cli#reporters). |
| `baselineChecks` | object | none | Regression rules. See [CI and baselines](/guide/ci#regression-checks). |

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

Discovery and reporting settings (`include`, `exclude`, `isolation`, `fileConcurrency`, `reporters`, `directory`) apply to the whole CLI run, so set them in the config file. `runBudget` and `fileConcurrency` can only be set there (or, for `fileConcurrency`, with its flag): setting them in `suiteTest` or test options is an error.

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

The returned function also has `skip`, `only`, `concurrent`, `each`, `extend`, `for` and `todo`, like Vitest's `test`.

Individual tests accept every config option above except `runBudget`, plus:

| Option | Description |
| --- | --- |
| `caseId` | Stable identity for [baselines](/guide/ci) |
| `fixture` | Data hashed into the fixture fingerprint |
| `metadata` | Extra provenance for every record in the test |
| `evaluator` | Default evaluator for `toMeetCriterion`, such as an [AI judge](/guide/judges) |
| `task` | What the test asks the agent to do. Judges get it with each `toMeetCriterion`. See [The task under test](/guide/judges#the-task-under-test). |
| `setup(env)` | Per-trial setup. See [Fixtures](/guide/fixtures#setup). |

A numeric third argument sets `timeout`, the limit of each execution: `test(name, fn, 10_000)`. In Vitest it limits the whole test. Use `trialTimeout` for that.
