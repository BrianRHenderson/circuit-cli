import { describe, expect, it } from 'vitest';
import { costUnits, RunBudgetLedger } from '../src/run-budget.js';

describe('run budget ledger', () => {
  it('rounds decimal amounts at the billionth without floating-point scaling', () => {
    expect(costUnits(1e-10, 'down')).toBe(0n);
    expect(costUnits(1e-10, 'up')).toBe(1n);
    expect(costUnits(0.000000001, 'up')).toBe(1n);
    expect(costUnits(0.1000000001, 'down')).toBe(100000000n);
    expect(costUnits(0.1000000001, 'up')).toBe(100000001n);
  });
  it('serializes shared and category limits and retains uncertain reservations', () => {
    const ledger = new RunBudgetLedger({ modelCalls: 2, cost: 1, agent: { modelCalls: 1 } });
    ledger.reserve('a', 'agent', 0.4);
    ledger.dispatch('a');
    expect(() => ledger.reserve('b', 'agent', 0.1)).toThrow();
    ledger.reserve('c', 'evaluator', 0.6);
    ledger.dispatch('c');
    expect(() => ledger.reserve('d', 'evaluator', 0)).toThrow();
    ledger.settle('a', 0.1);
    ledger.settle('a', 0.4);
    ledger.settle('c');
    expect(ledger.snapshot().overall).toMatchObject({ calls: 2, spentUnits: '100000000', pendingUnits: '600000000', missingCosts: 1 });
    expect(JSON.parse(JSON.stringify(ledger.snapshot()))).toEqual(ledger.snapshot());
  });
  it('requires hard guarantees, releases cancelled reservations, and halts on violation', () => {
    const ledger = new RunBudgetLedger({ cost: 1, modelCalls: 1 });
    expect(() => ledger.reserve('unknown', 'agent')).toThrow(/guaranteed/);
    ledger.reserve('cancelled', 'agent', 0.1);
    ledger.cancel('cancelled');
    ledger.reserve('actual', 'agent', 0.1);
    ledger.dispatch('actual');
    expect(() => ledger.settle('actual', 0.2)).toThrow(/guarantee violated/);
    expect(() => ledger.reserve('later', 'agent', 0)).toThrow(/guarantee violated/);
  });
  it('permits soft overrun and reports missing charges', () => {
    const ledger = new RunBudgetLedger({ cost: 1, modelCalls: 3, enforcement: 'soft' });
    ledger.reserve('a', 'agent'); ledger.dispatch('a');
    ledger.reserve('b', 'evaluator'); ledger.dispatch('b');
    ledger.settle('a', 1.1); ledger.settle('b');
    expect(ledger.snapshot().overall).toMatchObject({ spentUnits: '1100000000', overrunUnits: '100000000', missingCosts: 1 });
    expect(() => ledger.reserve('c', 'agent')).toThrow(/Cost budget/);
  });
});

it('serializes racing clients and rejects stale generations', async () => {
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const coordinator = await startBudgetCoordinator({ modelCalls: 1 });
  try {
    const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
    const outcomes = await Promise.allSettled(['a', 'b'].map(id => budgetRequest(coordinator.endpoint, { action: 'reserve', generation, id, category: 'agent' })));
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(coordinator.snapshot().overall.calls).toBe(1);
    coordinator.reset();
    await expect(budgetRequest(coordinator.endpoint, { action: 'dispatch', generation, id: 'a' })).rejects.toThrow(/Stale/);
    expect(coordinator.snapshot().overall.calls).toBe(0);
  } finally { await coordinator.close(); }
});

it('does not require a cost guarantee for a call-only budget', () => {
  const ledger = new RunBudgetLedger({ modelCalls: 2 });
  ledger.reserve('a', 'agent'); ledger.dispatch('a'); ledger.settle('a', 0.25);
  expect(ledger.snapshot().halted).toBeNull();
  ledger.reserve('b', 'evaluator');
});
