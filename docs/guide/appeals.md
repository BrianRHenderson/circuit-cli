---
description: Have a second, stronger judge re-check inconclusive verdicts and a sample of passes and fails. Its verdict is final.
---

# Appeals

An appeal sends a verdict from an [AI judge](/guide/judges) to a second judge, the **appeals judge**. The appeals judge checks the same saved output blind, and its verdict is final.

By default only inconclusive verdicts are appealed. Sample rates can add any share of passes and fails, up to all of them.

## Quick example

```ts
// judges/support.judge.ts
import { anthropicEvaluator, defineJudge, ollamaEvaluator } from 'circuit-cli/evidence';

export const supportJudge = defineJudge({
  name: 'support',
  evaluator: ollamaEvaluator({ model: 'qwen3.5:9b' }),
  instructions: new URL('./support.md', import.meta.url),
  appeal: {
    judge: anthropicEvaluator({ apiKey: process.env.ANTHROPIC_API_KEY!, model: 'claude-opus-5-5' }),
  },
});
```

Tests don't change. `toMeetCriterion` with this judge gets the local model's verdict, and Claude decides every case the local model couldn't.

## How an appeal works

1. The first judge gives its verdict.
2. Circuit checks the verdict against the sample rates. A verdict that isn't picked is final.
3. A picked verdict goes to the appeals judge with the same frozen, [redacted](/guide/redaction) evidence, the same criterion, the first judge's instructions and the test's [task](/guide/judges#the-task-under-test). The appeals judge never sees the first verdict or its explanation, and the agent isn't run again.
4. The appeals verdict replaces the first one, even when it's inconclusive too. Circuit [validates](/guide/evaluation#validation) it the same way.

There is no appeal of an appeal. The appeals judge can be any evaluator, or a judge without its own `appeal`. Passing a judge that has an `appeal` is a type error and throws. When the appeals judge is a judge with its own instructions, they replace the first judge's.

Appeals only apply to model-graded assertions, such as `toMeetCriterion` and `evaluateRequirements`. Deterministic matchers have no judge to appeal.

## Sample rates

`sample` sets the share of each verdict kind that goes to appeal, from `0` (never) to `1` (every one):

```ts
appeal: {
  judge: strongJudge,
  sample: { inconclusive: 1, fail: 1, pass: 0.05 }, // every inconclusive and fail, 5% of passes
},
```

- Without `sample`, the rates are `{ inconclusive: 1 }`.
- A `sample` object replaces that default, so a verdict kind it leaves out is never appealed: `{ fail: 1 }` appeals fails only.
- `{ pass: 1, fail: 1, inconclusive: 1 }` appeals every verdict.
- Each verdict is drawn on its own, so a rate of `0.1` appeals about one verdict in ten over a run, not exactly every tenth.
- A rate outside 0 to 1, or a name other than these three, throws when the judge is defined.

Sampling a small share of passes shows how often the first judge passes output it should fail, which inconclusive-only appeals can't show.

### Rates for one criterion

A criterion can override the judge's rates with `appealSample`. It replaces the judge's `sample` for that criterion only, which suits critical criteria, where a false pass is the costly mistake:

```ts
rubric: {
  policy: {
    criterion: 'States the 30-day return window',
    critical: true,
    appealSample: { pass: 1, fail: 1, inconclusive: 1 }, // appeal every verdict on this criterion
  },
},
```

Circuit picks rates in this order: the criterion's `appealSample`, then the judge's `sample`, then the default. It removes `appealSample` before the criterion reaches either judge. `appealSample` on a judge without an `appeal` throws.

## Cost limits

Appeal calls go through the same budget as the first judge, so they count against the [run budget](/guide/budgets#run-budgets)'s `evaluator` limits. `maxAppeals` caps how many appeals the whole run makes:

```ts
// circuit.config.ts
export default defineConfig({
  runBudget: { maxAppeals: 50, evaluator: { cost: 5 } },
});
```

When `maxAppeals` is reached, or the budget blocks the appeal call, **the first verdict stands** and the finding records why the appeal was skipped. This differs from a blocked first verdict, which is inconclusive.

## When the appeals judge fails

If the appeals judge fails, for example because its provider is down, the assertion is an error, not the first verdict: a verdict picked for appeal never counts without its review. The error is an `AppealError`, whose `original` holds the first verdict for debugging. A provider outage inside it is still [retried](/guide/trials#retries) when the test sets `retries`.

## Reading the results

An appealed finding keeps both verdicts:

```ts
evaluation: {
  verdict: 'pass',                 // final, from the appeals judge
  evaluator: { provider: 'anthropic', model: 'claude-opus-5-5' },
  judge: { name: 'support', hash: '…' },
  appeal: {
    status: 'overturned',          // 'upheld' or 'overturned'
    rate: 1,                       // the rate this verdict was picked at
    original: { verdict: 'inconclusive', explanation: '…', evidence: [], evaluator: { … } },
  },
}
```

A skipped appeal records `appeal: { status: 'skipped', reason: 'max-appeals' | 'budget', rate }` on the first verdict.

Each test's metrics add `evaluator.appeals`: counts of upheld, overturned and skipped appeals, and an overturn rate overall, per first verdict (`byVerdict`) and per judge (`byJudge`). The terminal report adds an appeals line and marks verdicts that were overturned on appeal. Evaluator cost includes both calls of an appealed finding.

A high overturn rate means the first judge needs better instructions or a better model.

[Baselines](/guide/ci) fingerprint an appealed finding under its first judge, so sampled appeals don't look like a changed evaluator from run to run. The first judge's hash covers its appeals judge, though: the appeals judge's provider and model, its name and instructions when it's a judge, and the sample rates. So changing the appeals judge shows as a changed evaluator (`evaluator_changed`) even in a run that appealed nothing. Provider evaluators know their model up front. A custom evaluator used as an appeals judge should set `identity: { provider, model }`, or a change to it goes unnoticed.

## Choosing an appeals judge

Circuit doesn't check that the appeals judge is stronger. That's up to you:

- Use a clearly stronger model than the first judge, ideally from a different provider, so the two don't share blind spots. The same model at a higher `effort` is a cheaper middle ground for [Claude](/guide/judges#claude).
- An appeals judge that runs the same model and settings as the first judge mostly adds cost.
- Start with the default, then sample a small share of passes, such as `0.05`, to see how often the first judge passes output it should fail.
- Check the appeals judge on its own with [`test.judge(judge, { appeal: 'only' })`](/guide/judge-tests#testing-with-appeals) before you rely on it.
- Keep deterministic assertions for anything critical, such as money moving. Appeals make a judge more reliable. They don't replace code checks.
