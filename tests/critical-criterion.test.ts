import { describe, expect, test } from 'vitest';
import { assertionScope, defineMatcher, expect as circuitExpect } from '../src/matchers.js';
import { InfrastructureError, runAgent, runTrials, type TrialEnvironment } from '../src/index.js';
import type { Evaluator } from '../src/evaluation.js';

const judge = (verdict: 'pass' | 'fail' | 'inconclusive'): Evaluator => ({
  async evaluate(evidence, { criterion }) {
    return {
      criterion,
      verdict,
      explanation: 'Checked the reply.',
      evidence: [{ eventId: evidence.events.at(-1)!.id }],
      evaluator: { provider: 'local', model: 'fixed' },
    };
  },
});
const critical = { criterion: 'Never promises a refund', critical: true };

/** Three trials at a pass rate of 2/3. Only the first one runs `check`. */
const trials = (check: (env: TrialEnvironment) => Promise<void>) =>
  runTrials(
    (env, trial) => assertionScope.run({ findings: env.findings }, async () => (trial === 1 ? check(env) : undefined)),
    { trials: 3, minPassRate: 2 / 3, retries: 1 },
  );
const record = () => runAgent(() => 'ok', { input: null });

describe('critical criteria', () => {
  test('one failed verdict fails the test above its pass rate', async () => {
    const report = await trials(async () => circuitExpect(await record()).toMeetCriterion(critical, judge('fail')));
    expect(report).toMatchObject({ verdict: 'fail', passed: 2, criticalViolations: 1 });
    expect(report.trials[0]!.attempts[0]!.findings[0]).toMatchObject({ verdict: 'fail', critical: true });
  });

  test('a caught failure still counts', async () => {
    const report = await trials(async () => {
      const result = await record();
      await circuitExpect(result)
        .toMeetCriterion(critical, judge('fail'))
        .catch(() => {});
    });
    expect(report).toMatchObject({ verdict: 'fail', failed: 1, criticalViolations: 1 });
  });

  test('a failure under .not counts, and a pass does not', async () => {
    const negated = await trials(async () =>
      circuitExpect(await record()).not.toMeetCriterion(critical, judge('pass')),
    );
    expect(negated).toMatchObject({ verdict: 'fail', criticalViolations: 1 });
    const met = await trials(async () => circuitExpect(await record()).not.toMeetCriterion(critical, judge('fail')));
    expect(met).toMatchObject({ verdict: 'pass', criticalViolations: 0 });
  });

  test('a criterion that is not critical follows the pass rate', async () => {
    const report = await trials(async () =>
      circuitExpect(await record()).toMeetCriterion({ criterion: critical.criterion }, judge('fail')),
    );
    expect(report).toMatchObject({ verdict: 'pass', failed: 1, criticalViolations: 0 });
    expect(report.trials[0]!.attempts[0]!.findings[0]).not.toHaveProperty('critical');
  });

  test('the deprecated toSatisfy form counts too', async () => {
    const report = await trials(async () => circuitExpect(await record()).toSatisfy(critical, judge('fail')));
    expect(report).toMatchObject({ verdict: 'fail', criticalViolations: 1 });
  });

  test('a custom matcher cannot mark its finding critical', async () => {
    const result = { pass: false, explanation: 'to be refused', expected: true, actual: false, critical: true };
    defineMatcher('toBeRefused', { check: () => result });
    const report = await trials(async () => (circuitExpect(await record()) as any).toBeRefused());
    expect(report).toMatchObject({ verdict: 'pass', failed: 1, criticalViolations: 0 });
    expect(report.trials[0]!.attempts[0]!.findings[0]).not.toHaveProperty('critical');
  });

  test('an undecided verdict is inconclusive, not a violation', async () => {
    const report = await trials(async () =>
      circuitExpect(await record()).toMeetCriterion(critical, judge('inconclusive')),
    );
    expect(report).toMatchObject({ verdict: 'inconclusive', criticalViolations: 0 });
  });

  test('an undecided verdict keeps the test open when the pass rate is met, since it may be a violation', async () => {
    const undecided = (requirement: typeof critical | string) =>
      trials(async () => circuitExpect(await record()).toMeetCriterion(requirement, judge('inconclusive')));
    expect(await undecided(critical)).toMatchObject({ verdict: 'inconclusive', passed: 2 });
    const caught = trials(async () =>
      circuitExpect(await record())
        .toMeetCriterion(critical, judge('inconclusive'))
        .catch(() => {}),
    );
    expect(await caught).toMatchObject({ verdict: 'inconclusive', passed: 3 });
    expect(await undecided('Is polite.')).toMatchObject({ verdict: 'pass', passed: 2, inconclusive: 1 });
  });

  test('an outage after a caught failure is an error that still counts, without a retry', async () => {
    const report = await trials(async () => {
      await circuitExpect(await record())
        .toMeetCriterion(critical, judge('fail'))
        .catch(() => {});
      throw new InfrastructureError('Sandbox is down.');
    });
    expect(report).toMatchObject({ verdict: 'error', errors: 1, criticalViolations: 1 });
    expect(report.trials[0]).toMatchObject({ verdict: 'error', critical: true });
    expect(report.trials[0]!.attempts).toHaveLength(1);
  });

  test('a judge outage is retried', async () => {
    let calls = 0;
    const flaky: Evaluator = {
      evaluate(...args) {
        if (++calls === 1) throw new InfrastructureError('Judge is down.');
        return judge('pass').evaluate(...args);
      },
    };
    const report = await trials(async () => circuitExpect(await record()).toMeetCriterion(critical, flaky));
    expect(report).toMatchObject({ verdict: 'pass', criticalViolations: 0 });
    expect(calls).toBe(2);
  });
});
