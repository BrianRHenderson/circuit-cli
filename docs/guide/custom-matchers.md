---
description: Write your own evidence-aware matchers with defineMatcher.
---

# Custom matchers

`defineMatcher` registers a matcher that gets the same treatment as the built-ins: findings, citations, coverage checks and inconclusive handling.

```ts [tests/matchers.ts]
import { defineMatcher } from 'circuit-cli';

declare module 'vitest' {
  interface Matchers<R, T> {
    toStartWithTool(name: string): Promise<void>;
  }
}

defineMatcher('toStartWithTool', {
  requires: ['tools'],
  async check(record, expected: string) {
    const event = record.events.find((e) => e.type === 'tool.requested');
    return {
      pass: event?.name === expected,
      expected,
      actual: event?.name ?? null,
      explanation: 'first tool requested',
      evidenceIds: event ? [event.id] : [],
    };
  },
});
```

```ts
import './matchers';

test('starts by looking up the order', async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: true });
  const record = await run(agent, { input: 'ORD-1' });
  await expect(record).toStartWithTool('getOrder');
});
```

TypeScript has to find the same Vitest as Circuit for this declaration. If your project has a Vitest of its own, it needs version 5 too. With an older one, the matcher works but its type is missing.

::: tip Register once
Put matchers in a module and import it from a Vitest [setup file](https://vitest.dev/config/#setupfiles) so every test file gets them.
:::

## The check function

`check(record, ...args)` receives the execution record and the arguments passed to the matcher. It returns a `MatchResult`:

| Field | Type | Description |
| --- | --- | --- |
| `pass` | `boolean \| null` | `true` or `false` when decisive, `null` when the evidence is insufficient |
| `expected` | `unknown` | Shown in failure messages and findings |
| `actual` | `unknown` | Shown in failure messages and findings |
| `explanation` | `string` | Short description of what was checked |
| `evidenceIds` | `string[]` | IDs of the events that support the verdict |
| `gap` | `Gap` | Optional, with `pass: null`: which evidence was missing. Circuit then writes the inconclusive message, with a reason, a fix and a docs link, the way built-in matchers do. Without it, your `explanation` is the message. |

A `Gap` is `{ kind: 'tools' \| 'models', coverage, adapter }`, `{ kind: 'usage', metric: 'tokens' \| 'cost' }` or `{ kind: 'redacted' }`.

## `requires`

List the coverage keys your matcher depends on: `'output'`, `'tools'`, `'models'`, `'memory'`, `'messages'` or `'usage'`. If the record's coverage for any of them isn't `complete`, Circuit returns inconclusive (`Missing telemetry: tools`) without calling `check`.

## Rules

- Return `pass: null` when you can't decide. Circuit throws `InconclusiveError`.
- `.not` negates boolean results only. A `null` stays inconclusive.
- Every ID in `evidenceIds` must exist in the record. Citing a missing event is an error.
- Built-in matcher names can't be replaced.
- If `check` throws, the finding is recorded with verdict `error` and the error propagates.
