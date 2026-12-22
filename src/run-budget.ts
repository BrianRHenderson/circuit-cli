// The run budget: one count of model calls and cost that every test worker shares. It keeps the same
// books as `budget` and `testBudget`, but calls never wait for each other, so those that are already
// running when the cost limit is reached can go over it. run-budget-ipc.ts connects workers to it.
import { BudgetError, BudgetLedger, type Budget } from './budget-ledger.js';
import type { MaybePromise } from './controllers.js';

/** The run budget refused a model call. */
export class BudgetBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetBlockedError';
  }
}

/** What a model call needs from the run budget. */
export interface RunBudget {
  /** Counts a call that is about to start. Throws a `BudgetBlockedError` when a limit is reached. */
  start(): MaybePromise<void>;
  /** Adds what a call cost. Leave `cost` out when the call succeeded and its cost is unknown. */
  charge(cost?: number): MaybePromise<void>;
}

/** True when the config limits the run, so the CLI has to keep count. */
export function hasRunBudgetLimits({ modelCalls, cost }: Budget) {
  return modelCalls !== undefined || cost !== undefined;
}

/**
 * What a finished call counts as: the cost it reported, else the highest cost its author declared. A value
 * that is no cost, such as NaN, says nothing, so the result is undefined when neither is usable.
 */
export function countedCost(reported: number | undefined, maximum: number | undefined) {
  return [reported, maximum].find((cost) => cost !== undefined && Number.isFinite(cost) && cost >= 0);
}

export class RunBudgetCounter implements RunBudget {
  private readonly ledger: BudgetLedger;
  private blocked = 0;
  private reason: string | null = null;
  constructor(readonly limit: Budget) {
    this.ledger = new BudgetLedger(limit, { name: 'runBudget' });
  }
  start() {
    try {
      this.ledger.count();
      this.ledger.assertOpen();
    } catch (error) {
      if (!(error instanceof BudgetError)) throw error;
      this.blocked++;
      this.reason ??= error.message;
      throw new BudgetBlockedError(error.message);
    }
  }
  charge(cost?: number) {
    try {
      this.ledger.charge(cost);
    } catch (error) {
      // The call is already paid for. The next one is refused.
      if (!(error instanceof BudgetError)) throw error;
    }
  }
  snapshot() {
    return {
      /** Calls that started. */
      modelCalls: this.ledger.calls - this.blocked,
      /** What they cost, or null when one didn't say. */
      cost: this.ledger.cost,
      limit: { ...this.limit },
      /** Calls that were refused, and why the first one was. */
      blocked: this.blocked,
      reason: this.reason,
    };
  }
}
