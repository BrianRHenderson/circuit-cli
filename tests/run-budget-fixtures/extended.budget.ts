import { expect, test } from '../../src/index.js';
const extended = test.extend<{ value: string }>({ value: 'ok' });
extended('extended evaluator is budgeted', async ({ run, value }) => {
  const record = await run(() => value, { input: null });
  await expect(record).toMeetCriterion('quality', {
    budgetAware: true,
    async evaluate(r, criterion, context) {
      await context!.modelCall(async () => ({ value: 'x' }));
      return {
        verdict: 'pass',
        criterion: criterion.criterion,
        explanation: 'ok',
        evidence: [{ eventId: r.events[0]!.id }],
        evaluator: { provider: 'test', model: 'test' },
      };
    },
  });
});
