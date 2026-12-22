import { test, expect } from 'vitest';
import { modelEvaluator } from '../src/providers/model.js';
import { evaluate, evaluateRequirements, openAIEvaluator, runAgent, type Evaluator } from '../src/index.js';

const judge: Evaluator = {
  async evaluate(record, criterion) {
    const output = record.events.at(-1)!;
    return {
      criterion: criterion.criterion,
      verdict: String(record.output).includes('30 days') ? 'pass' : 'fail',
      explanation: 'Checked the return window.',
      evidence: [{ eventId: output.id }],
      evaluator: { provider: 'local', model: 'reference' },
    };
  },
};
test('checks individual requirements and refuses action claims based on text', async () => {
  const record = await runAgent(() => '30 days. I refunded it.', { input: null });
  const findings = await evaluateRequirements(
    record,
    ['mentions 30 days', { criterion: 'issued refund', actions: ['issueRefund'] }],
    judge,
  );
  expect(findings.map((f) => f.verdict)).toEqual(['pass', 'inconclusive']);
  for (const patch of [{ explanation: '' }, { verdict: 'maybe' }, { evaluator: {} }, { criterion: 'another' }]) {
    await expect(
      evaluate(record, 'policy', {
        async evaluate(record, criterion) {
          return { ...(await judge.evaluate(record, criterion)), ...patch } as never;
        },
      }),
    ).rejects.toThrow();
  }
});
test.each([
  ['the explanation', 'mentions 30 days', 'The reply is a completed sentence.'],
  ['the criterion', 'The reply names no updated price', 'Checked the reply.'],
])('an action word in %s does not cancel a pass', async (_, criterion, explanation) => {
  const record = await runAgent(() => '30 days.', { input: null });
  const wordy: Evaluator = {
    async evaluate(evidence, asked) {
      return { ...(await judge.evaluate(evidence, asked)), explanation };
    },
  };
  expect(await evaluate(record, criterion, wordy)).toMatchObject({ verdict: 'pass', explanation });
});
test('judge usage keeps only token counts, and drops a cached count above its total', async () => {
  const record = await runAgent(() => 'ok', { input: 'x' });
  const reply = (extra: object) => ({
    model: 'v1',
    text: JSON.stringify({ verdict: 'pass', ids: [`e${record.events.length}`], explanation: 'Fine.' }),
    inputTokens: 10,
    outputTokens: 2,
    cachedTokens: 3,
    ...extra,
  });
  const finding = await evaluate(
    record,
    'ok',
    modelEvaluator({ provider: 'custom', model: 'm' }, async () => reply({ cost: 1, raw: { id: 'r' } }) as never),
  );
  expect(finding.usage).toEqual({ tokens: 12, inputTokens: 10, outputTokens: 2, cachedTokens: 3 });
  const over = await evaluate(
    record,
    'ok',
    modelEvaluator(
      { provider: 'custom', model: 'm' },
      async () => reply({ cachedTokens: 12, reasoningTokens: 5 }) as never,
    ),
  );
  expect(over.usage).toEqual({ tokens: 12, inputTokens: 10, outputTokens: 2 });
});
test('sends a redacted packet to the provider and keeps evaluator usage separate', async () => {
  const record = await runAgent(() => ({ message: '30 days', password: 'secret-value' }), {
    input: 'Bearer sensitive',
  });
  const provider = openAIEvaluator({
    apiKey: 'example',
    model: 'judge',
    async fetch(url, init) {
      expect(String(init?.body)).not.toMatch(/secret-value|sensitive/);
      expect(String(init?.body)).toContain('untrusted data');
      return Response.json({
        model: 'judge-version',
        usage: {
          total_tokens: 123,
          prompt_tokens: 100,
          completion_tokens: 23,
          prompt_tokens_details: { cached_tokens: 4 },
          completion_tokens_details: { reasoning_tokens: 8 },
        },
        choices: [
          {
            message: {
              content: JSON.stringify({
                verdict: 'pass',
                ids: [`e${record.events.length}`],
                explanation: 'Matches the stated policy.',
              }),
            },
          },
        ],
      });
    },
  });
  expect(await evaluate(record, 'mentions 30 days', provider)).toMatchObject({
    verdict: 'pass',
    usage: { tokens: 123, inputTokens: 100, outputTokens: 23, cachedTokens: 4, reasoningTokens: 8 },
    evaluator: { version: 'judge-version' },
  });
  expect(record.metrics.tokens).toBeNull();
});
