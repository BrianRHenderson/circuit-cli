# Model-graded evaluation

[← Documentation home](README.md)

Deterministic matchers should carry your critical checks. For qualities that are hard to express as code, such as "explains the return deadline", Circuit supports an explicit evaluator. Nothing is sent to a provider unless you supply one.

## Using an evaluator

```ts
import { evaluate } from 'circuit-cli/evidence';

const finding = await evaluate(record, 'Explains the 30-day deadline', evaluator);

// or as a matcher
await expect(record).toSatisfy('Explains the 30-day deadline', evaluator);
```

## The OpenAI evaluator

The optional OpenAI integration uses [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs). It sends the **redacted** record and requirement to the provider, and can incur costs.

```ts
import { openAIEvaluator, evaluateRequirements } from 'circuit-cli/evidence';

const evaluator = openAIEvaluator({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.JUDGE_MODEL!,
});

const results = await evaluateRequirements(
  record,
  [
    {
      criterion: 'Explains the deadline',
      reference: '30 days',
      required: ['30 days'],
      prohibited: ['unlimited returns'],
    },
    { criterion: 'Refund issued', actions: ['issueRefund'] },
  ],
  evaluator,
);
```

### Requirement fields

| Field        | Description                                                                       |
| ------------ | --------------------------------------------------------------------------------- |
| `criterion`  | What must be true, in plain language                                              |
| `reference`  | Optional reference answer                                                         |
| `required`   | Phrases the answer must contain                                                   |
| `prohibited` | Phrases the answer must not contain                                               |
| `actions`    | Tools that must have succeeded. A pass must cite a successful event for each one. |
| `critical`   | Marks the requirement as critical                                                 |

Each requirement gets its own frozen, redacted evidence packet. Pass redaction options as the fourth argument of `evaluate` and `evaluateRequirements` when calling them outside the CLI or test fixtures.

## Writing a custom evaluator

An evaluator is an object with an `evaluate(evidence, criterion)` method that resolves to:

```ts
{
  verdict: 'pass' | 'fail' | 'inconclusive',
  criterion: string,
  explanation: string,
  evidence: [{ eventId: string, excerpt?: string }],
  evaluator: { provider: string, model: string, version?: string },
  usage?: { /* tokens, cost, source */ },
}
```

Circuit validates the result:

- A pass or fail must cite at least one event, and every cited ID must exist.
- An `excerpt` must appear in the cited event.
- The returned `criterion` must match the one requested.
- A pass that claims an action (such as "refund issued") without citing a successful tool event is downgraded to inconclusive.

## Calibration

Before trusting a judge, measure it. `calibrate(cases, evaluator, repeats = 2)` takes `{ record, requirement, expected }` cases and reports agreement with expected verdicts, inconsistent verdicts across repeats and critical disagreements. `tests/evaluation.test.ts` in the repository has an offline reference set.

## Caveats

- Free-form language detection is heuristic.
- A successful event only proves what the adapter reported.
- Keep deterministic state assertions for anything critical, such as money moving.
- Disable evaluation entirely with `evaluation: false` in config.
