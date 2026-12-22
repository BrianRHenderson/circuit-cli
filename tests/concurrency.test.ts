import { expect, test } from 'vitest';
import { evaluateRequirements, runAgent, type Evaluator } from '../src/index.js';
import { mapConcurrently } from '../src/concurrency.js';
import { judgeCase } from '../src/judge-case-run.js';

const record = await runAgent(() => 'ok', { input: null });
/** A judge that takes a moment, and remembers how many of its calls overlapped. */
function slowJudge(failOn?: string) {
  const seen = { running: 0, most: 0, calls: 0 };
  const judge: Evaluator = {
    async evaluate(evidence, { criterion }) {
      seen.calls++;
      seen.most = Math.max(seen.most, ++seen.running);
      await new Promise((done) => setTimeout(done, 5));
      seen.running--;
      if (criterion === failOn) throw Error('judge down');
      return {
        verdict: 'pass',
        criterion,
        explanation: 'ok',
        evidence: [{ eventId: evidence.events[0]!.id }],
        evaluator: { provider: 'local', model: 'slow' },
      };
    },
  };
  return { judge, seen };
}
const criteria = Array.from({ length: 10 }, (_, i) => 'criterion ' + i);

test('evaluateRequirements judges four at once by default, in order', async () => {
  const { judge, seen } = slowJudge();
  const findings = await evaluateRequirements(record, criteria, judge);
  expect(findings.map((finding) => finding.criterion)).toEqual(criteria);
  expect(seen).toMatchObject({ calls: 10, most: 4 });
});

test('evaluateRequirements starts no other requirement after a failure', async () => {
  const { judge, seen } = slowJudge('criterion 1');
  await expect(evaluateRequirements(record, criteria, judge, undefined, { concurrency: 1 })).rejects.toThrow(
    'judge down',
  );
  expect(seen).toMatchObject({ calls: 2, most: 1 });
});

test('judgeCase limits its repeats, and starts no other after a failure', async () => {
  const { judge, seen } = slowJudge('x');
  const run = await judgeCase(record, { criterion: 'y' }, judge, 6, { concurrency: 2 });
  expect(run.findings).toHaveLength(6);
  expect(seen).toMatchObject({ calls: 6, most: 2 });
  const failed = await judgeCase(record, { criterion: 'x' }, judge, 6, { concurrency: 2 });
  expect(failed.errors).toHaveLength(2);
  expect(seen.calls).toBe(8);
});

test('refuses a limit that would run nothing', async () => {
  for (const limit of [0, -1, 1.5, NaN])
    await expect(mapConcurrently([1], limit, async () => 1)).rejects.toThrow(
      'concurrency must be a positive whole number.',
    );
  expect(await mapConcurrently([], 3, async () => 1)).toEqual([]);
});
