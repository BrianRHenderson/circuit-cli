---
description: Have a second, stronger judge decide the cases the first one couldn't. Its verdict is final.
---

# Appeals

An appeal sends an inconclusive verdict from an [AI judge](/guide/judges) to a second judge, the **appeals judge**. The appeals judge checks the same saved output blind, and its verdict is final.

Passes and fails are never appealed.

## Quick example

```ts
// judges/support.judge.ts
import { anthropicEvaluator, defineJudge, ollamaEvaluator } from 'circuit-cli/evidence';

export const supportJudge = defineJudge({
  name: 'support',
  evaluator: ollamaEvaluator({ model: 'qwen3.5:9b' }),
  instructions: new URL('./support.md', import.meta.url),
  appeal: anthropicEvaluator({ apiKey: process.env.ANTHROPIC_API_KEY!, model: 'claude-opus-5-5' }),
});
```

Tests don't change. `toMeetCriterion` with this judge gets the local model's verdict, and Claude decides every case the local model couldn't.

## How an appeal works

1. The first judge gives its verdict.
2. A pass or a fail is final. An inconclusive verdict, also one from a judge whose replies couldn't be used, goes to the appeals judge with the same frozen, [redacted](/guide/redaction) evidence, the same criterion, the first judge's instructions and the test's [task](/guide/judges#the-task-under-test). The appeals judge never sees the first verdict or its explanation, and the agent isn't run again.
3. The appeals verdict replaces the first one, even when it's inconclusive too. Circuit [validates](/guide/evaluation#validation) it the same way.

There is no appeal of an appeal. The appeals judge can be any evaluator, or a judge without its own `appeal`. Passing a judge that has an `appeal` is a type error and throws. When the appeals judge is a judge with its own instructions, they replace the first judge's.

Appeals only apply to model-graded assertions, such as `toMeetCriterion` and `evaluateRequirements`. Deterministic matchers have no judge to appeal.

## Cost limits

Appeal calls go through the same budget as the first judge, so they count against the [run budget](/guide/budgets#run-budgets). When the budget blocks the appeal call, **the first verdict stands** and the finding records that the appeal was skipped.

## When the appeals judge fails

If the appeals judge fails, for example because its provider is down, the assertion is an error, not the first verdict. The error is an `AppealError`, whose `original` holds the first verdict for debugging. A provider outage inside it is still [retried](/guide/trials#retries) when the test sets `retries`.

## Reading the results

An appealed finding keeps both verdicts:

```ts
evaluation: {
  verdict: 'pass',                 // final, from the appeals judge
  evaluator: { provider: 'anthropic', model: 'claude-opus-5-5' },
  judge: { name: 'support', hash: '…' },
  appeal: {
    status: 'overturned',          // 'upheld' or 'overturned'
    original: { verdict: 'inconclusive', explanation: '…', evidence: [], evaluator: { … } },
  },
}
```

`upheld` means the appeals judge was inconclusive too. A skipped appeal records `appeal: { status: 'skipped', reason: 'budget' }` on the first verdict.

Each test's metrics add `evaluator.appeals`: counts of upheld, overturned and skipped appeals, and an overturn rate overall and per judge (`byJudge`). The terminal report adds an appeals line and marks verdicts that were overturned on appeal. Evaluator cost includes both calls of an appealed finding.

Many appeals mean the first judge needs better instructions or a better model.

[Baselines](/guide/ci) fingerprint an appealed finding under its first judge, so an appeal in only some runs doesn't look like a changed evaluator from run to run. The first judge's hash covers its appeals judge, though: the appeals judge's provider and model, and its name and instructions when it's a judge. So changing the appeals judge shows as a changed evaluator (`evaluator_changed`) even in a run that appealed nothing. Provider evaluators know their model up front. A custom evaluator used as an appeals judge should set `identity: { provider, model }`, or a change to it goes unnoticed.

## Choosing an appeals judge

Circuit doesn't check that the appeals judge is stronger. That's up to you:

- Use a clearly stronger model than the first judge, ideally from a different provider, so the two don't share blind spots. The same model at a higher `effort` is a cheaper middle ground for [Claude](/guide/judges#claude).
- An appeals judge that runs the same model and settings as the first judge mostly adds cost.
- An appeal can't catch output that the first judge wrongly passes. [Judge tests](/guide/judge-tests) can: add cases it should fail.
- [Test the appeals judge on its own](/guide/judge-tests#testing-with-appeals) before you rely on it.
- Keep deterministic assertions for anything critical, such as money moving. Appeals make a judge more reliable. They don't replace code checks.
