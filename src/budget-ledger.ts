// `budget` and `testBudget`: the limits a worker checks itself, before and after each model call.
// The run budget, which spans workers, keeps the same books in run-budget.ts.
import { z } from 'zod';
import { budgetSchema, raceAbort } from './internal.js';
import { costUnits, unitsToCost } from './cost-units.js';

export interface Budget {
  modelCalls?: number;
  cost?: number;
}

/** A `budget` or `testBudget` limit stopped the execution. */
export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetError';
  }
}

export interface BudgetLabel {
  /** The setting this ledger enforces. Default `budget`. */
  name?: string;
  /** Where each limit was set, such as `the project config`, for error messages. */
  setIn?: Partial<Record<keyof Budget, string>>;
}

/** A call that may start or is running. `maximum` is its guaranteed highest cost, if it declares one. */
interface InFlight {
  maximum?: bigint;
}

export class BudgetLedger {
  calls = 0;
  private spent = 0n;
  /** Set once a call succeeded without reporting what it cost. The total is unknown from then on. */
  private unknown = false;
  private readonly cap?: bigint;
  private readonly inFlight = new Set<InFlight>();
  private waiting: Array<() => void> = [];
  constructor(
    readonly limit: Budget = {},
    private readonly label: BudgetLabel = {},
  ) {
    const parsed = budgetSchema.safeParse(limit);
    if (!parsed.success) throw Error('Invalid budget: ' + z.prettifyError(parsed.error));
    if (limit.cost !== undefined) this.cap = costUnits(limit.cost, 'down');
  }
  /** What the calls so far cost, or null when one didn't say. */
  get cost(): number | null {
    return this.unknown ? null : unitsToCost(this.spent);
  }
  /** Counts one model call, also when it is refused. */
  count() {
    this.calls++;
    if (this.calls > (this.limit.modelCalls ?? Infinity)) this.stop('modelCalls', 'reached');
  }
  /**
   * Waits until a call may start, and returns what ends it. Calls overlap only when their declared
   * maximums fit in what is left. Otherwise each one waits to learn what the calls before it cost.
   */
  async reserve(signal: AbortSignal, maximum?: number): Promise<() => void> {
    const call: InFlight = { maximum: this.maximumUnits(maximum) };
    while (!this.admits(call)) {
      signal.throwIfAborted();
      await raceAbort(new Promise<void>((resolve) => this.waiting.push(resolve)), signal);
    }
    this.inFlight.add(call);
    return () => {
      if (!this.inFlight.delete(call)) return;
      for (const wake of this.waiting.splice(0)) wake();
    };
  }
  /** Only a cost limit reads the declared maximum, so without one a bad value can't fail a call. */
  private maximumUnits(maximum?: number) {
    if (this.cap === undefined || maximum === undefined) return undefined;
    try {
      return costUnits(maximum, 'up');
    } catch {
      throw Error(`Invalid maxModelCallCost: ${maximum}. Use zero or a positive number.`);
    }
  }
  /** Throws when no more calls may start: spending has reached the cost limit, or is unknown. */
  assertOpen() {
    if (this.cap === undefined) return;
    this.assertKnown();
    if (this.spent >= this.cap) this.stop('cost', 'reached', this.spentText());
  }
  private admits(call: InFlight) {
    if (this.cap === undefined) return true;
    this.assertOpen();
    if (!this.inFlight.size) return true;
    let committed = this.spent;
    for (const { maximum } of [...this.inFlight, call]) {
      if (maximum === undefined) return false;
      committed += maximum;
    }
    return committed <= this.cap;
  }
  /** Adds what a call cost. Leave `cost` out when the call succeeded and its cost is unknown. */
  charge(cost?: number) {
    if (cost === undefined) this.unknown = true;
    // To the nearest, so floating-point noise such as 3 * 0.1 can't pass a limit.
    else this.spent += costUnits(cost, 'nearest');
    if (this.cap === undefined) return;
    this.assertKnown();
    if (this.spent > this.cap) this.stop('cost', 'exceeded', this.spentText());
  }
  private assertKnown() {
    if (this.unknown) this.stop('cost', "can't be checked", ': a model call reported no cost, so spending is unknown');
  }
  private spentText() {
    return ': ' + unitsToCost(this.spent) + ' spent';
  }
  private stop(metric: keyof Budget, what: string, detail = ''): never {
    const { name = 'budget', setIn } = this.label;
    const place = setIn?.[metric];
    throw new BudgetError(
      `${name}.${metric} ${this.limit[metric]} ${what}${place ? ` (set in ${place})` : ''}${detail}.`,
    );
  }
}

/** Runs `fn` on every ledger, so each one keeps its count, and then throws the first failure. */
function onEach(ledgers: readonly BudgetLedger[], fn: (ledger: BudgetLedger) => void) {
  const failures: unknown[] = [];
  for (const ledger of ledgers)
    try {
      fn(ledger);
    } catch (error) {
      failures.push(error);
    }
  if (failures.length) throw failures[0];
}

/** Admits one model call under every ledger, and returns what ends it. Holds nothing if one refuses. */
export async function admitCall(ledgers: readonly BudgetLedger[], signal: AbortSignal, maximum?: number) {
  onEach(ledgers, (ledger) => ledger.count());
  const ends: Array<() => void> = [];
  const end = () => ends.forEach((release) => release());
  try {
    // One at a time and always in the same order, so two calls can't each hold what the other needs.
    for (const ledger of ledgers) ends.push(await ledger.reserve(signal, maximum));
  } catch (error) {
    end();
    throw error;
  }
  return end;
}

export function chargeAll(ledgers: readonly BudgetLedger[], cost?: number) {
  onEach(ledgers, (ledger) => ledger.charge(cost));
}

/** The layers that can set a budget, in the words error messages use. */
export type BudgetLayer = readonly [place: string, budget: Budget | undefined];

/** Where each limit comes from. The lowest one wins, and the first layer that sets it is named. */
export function budgetSources(layers: readonly BudgetLayer[]): NonNullable<BudgetLabel['setIn']> {
  const lowest: Budget = {};
  const setIn: NonNullable<BudgetLabel['setIn']> = {};
  for (const [place, budget] of layers)
    for (const metric of ['modelCalls', 'cost'] as const) {
      const limit = budget?.[metric];
      if (limit === undefined || limit >= (lowest[metric] ?? Infinity)) continue;
      lowest[metric] = limit;
      setIn[metric] = place;
    }
  return setIn;
}
