# Configuration

[← Documentation home](README.md)

Configuration is optional. Create a starter file with:

```sh
npx circuit init
```

This writes `circuit.config.ts` and never overwrites an existing file. Use `--circuit-config <path>` to load a different file.

## Example

```ts
import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  include: ['tests/**/*.circuit.test.ts'],
  exclude: ['**/fixtures/**'],
  mode: 'mock',
  allowLive: false,
  timeout: 5000,
  concurrency: 2,
  trials: 3,
  minPassRate: 1,
  retries: 0,
  isolation: 'process',
  artifacts: 'on-failure',
  directory: '.circuit',
  reporters: ['terminal'],
  evaluation: false,
  budget: { steps: 5, modelCalls: 5 },
  testBudget: { cost: 1 },
  redaction: { keys: ['customerEmail'], secrets: ['private fixture text'] },
});
```

## Options

| Option           | Type                                  | Default        | Description                                                    |
| ---------------- | ------------------------------------- | -------------- | -------------------------------------------------------------- |
| `include`        | `string[]`                            | Vitest's       | Test file globs                                                |
| `exclude`        | `string[]`                            | Vitest's       | Globs to skip                                                  |
| `mode`           | `'mock' \| 'live'`                    | `'mock'`       | Dependency mode. See [live mode](testing-agents.md#live-mode). |
| `allowLive`      | `boolean`                             | `true`         | Set `false` to forbid live mode anywhere                       |
| `timeout`        | `number`                              | `5000`         | Per-execution timeout, ms                                      |
| `concurrency`    | `number`                              | `1`            | Trials run at once                                             |
| `trials`         | `number`                              | `1`            | Trials per test                                                |
| `minPassRate`    | `number`                              | `1`            | Required pass rate, 0 to 1                                     |
| `retries`        | `number`                              | `0`            | Retries for infrastructure errors                              |
| `isolation`      | `'worker' \| 'process'`               | `'worker'`     | `process` runs test files in isolated Vitest forks             |
| `artifacts`      | `'on-failure' \| 'always' \| 'never'` | `'on-failure'` | When to keep execution records                                 |
| `directory`      | `string`                              | `'.circuit'`   | Where artifacts and baselines go                               |
| `reporters`      | `('terminal' \| 'json' \| 'junit')[]` | `['terminal']` | Output formats                                                 |
| `evaluation`     | `boolean`                             | `true`         | Set `false` to forbid evaluator calls                          |
| `budget`         | `{ steps?, modelCalls?, cost? }`      | `{}`           | Per-execution limits                                           |
| `testBudget`     | `{ steps?, modelCalls?, cost? }`      | `{}`           | Per-test limits across trials and retries                      |
| `redaction`      | `{ keys?, secrets? }`                 | `{}`           | Extra [redaction rules](evidence-and-replay.md#redaction)      |
| `baselineChecks` | object                                | none           | Regression rules. See [Baselines in CI](baselines.md).         |

## Precedence

Settings apply in this order, later winning:

1. Built-in defaults
2. `circuit.config.ts`
3. `suiteTest(options)` for a group of tests
4. Options on an individual test
5. CLI flags

Some settings merge rather than override:

- **Budgets** take the tightest limit from any layer.
- **`allowLive: false` and `evaluation: false`** can't be re-enabled by a later layer.
- **Redaction rules** accumulate.

Discovery and reporting settings (`include`, `exclude`, `reporters`, `isolation`, `directory`) apply to the CLI run as a whole.

## Per-suite and per-test options

```ts
import { suiteTest, expect } from 'circuit-cli';

const test = suiteTest({ trials: 5, budget: { modelCalls: 3 } });

test('inherits the suite settings', async ({ run }) => {
  /* ... */
});
test('overrides some', { trials: 10, caseId: 'refund-happy-path' }, async ({ run }) => {
  /* ... */
});
```

Per-test options also accept `caseId`, `fixture`, `metadata`, `evaluator` and `setup`.
