export type BudgetCategory = 'agent' | 'evaluator';
export class BudgetBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetBlockedError';
  }
}
export interface RunBudgetLimit {
  cost?: number;
  modelCalls?: number;
}
export interface RunBudgetConfig extends RunBudgetLimit {
  enforcement?: 'hard' | 'soft';
  /** The most appeals in the run. Once reached, first verdicts stand. */
  maxAppeals?: number;
  agent?: RunBudgetLimit;
  evaluator?: RunBudgetLimit;
}

/** True when any scope of the config sets a cost or model-call limit. */
export function hasRunBudgetLimits(config: RunBudgetConfig) {
  return [config, config.agent, config.evaluator].some(
    (limit) => limit && (limit.cost !== undefined || limit.modelCalls !== undefined),
  );
}

/** True when the CLI needs a coordinator: for model-call or cost limits, or for `maxAppeals` alone. */
export function needsBudgetCoordinator(config: RunBudgetConfig) {
  return hasRunBudgetLimits(config) || config.maxAppeals !== undefined;
}

/** Convert the decimal representation, including exponents, without floating-point scaling. */
export function costUnits(value: number, rounding: 'down' | 'up' | 'nearest'): bigint {
  if (!Number.isFinite(value) || value < 0) throw Error('Invalid cost');
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) throw Error('Invalid cost');
  const digits = BigInt(match[1]! + (match[2] ?? ''));
  const shift = 9 + Number(match[3] ?? 0) - (match[2]?.length ?? 0);
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  const rest = digits % divisor;
  const carry = rounding === 'up' ? rest !== 0n : rounding === 'nearest' && rest * 2n >= divisor;
  return digits / divisor + (carry ? 1n : 0n);
}

/** The inverse of `costUnits`, for people to read. */
export function unitsToCost(units: bigint): number {
  return Number(units) / 1e9;
}

type Scope = { calls: number; spent: bigint; pending: bigint; missing: number };
type Reservation = {
  category: BudgetCategory;
  maximum: bigint;
  guaranteed: boolean;
  dispatched: boolean;
  settled: boolean;
};
const fresh = (): Scope => ({ calls: 0, spent: 0n, pending: 0n, missing: 0 });

/** Synchronous methods serialize all admissions when this ledger is owned by one coordinator. */
export class RunBudgetLedger {
  private scopes: Record<'overall' | BudgetCategory, Scope> = {
    overall: fresh(),
    agent: fresh(),
    evaluator: fresh(),
  };
  private reservations = new Map<string, Reservation>();
  private blocked: Array<{ id: string; reason: string }> = [];
  private appeals = { admitted: 0, refused: 0 };
  private halted?: string;
  constructor(readonly config: RunBudgetConfig) {
    if (config.enforcement !== undefined && !['hard', 'soft'].includes(config.enforcement))
      throw Error('Invalid enforcement');
    for (const limit of [config, config.agent, config.evaluator]) {
      if (!limit) continue;
      if (limit.cost !== undefined) costUnits(limit.cost, 'down');
      if (limit.modelCalls !== undefined && (!Number.isSafeInteger(limit.modelCalls) || limit.modelCalls < 0))
        throw Error('Invalid model call budget');
    }
    const { maxAppeals } = config;
    if (maxAppeals !== undefined && (!Number.isSafeInteger(maxAppeals) || maxAppeals < 0))
      throw Error('Invalid maxAppeals');
  }
  /** Admits one appeal under `maxAppeals`. A refusal isn't a budget block: the first verdict stands. */
  admitAppeal() {
    const max = this.config.maxAppeals;
    if (max !== undefined && this.appeals.admitted >= max) {
      this.appeals.refused++;
      return false;
    }
    this.appeals.admitted++;
    return true;
  }
  /** Gives back an admitted appeal whose call never started, such as one the budget blocked. */
  releaseAppeal() {
    if (this.appeals.admitted > 0) this.appeals.admitted--;
  }
  private limits(category: BudgetCategory): Array<[Scope, RunBudgetLimit]> {
    return [
      [this.scopes.overall, this.config],
      [this.scopes[category], this.config[category] ?? {}],
    ];
  }
  reserve(id: string, category: BudgetCategory, maximum?: number) {
    if (!id || !['agent', 'evaluator'].includes(category)) throw Error('Invalid reservation');
    if (this.reservations.has(id)) throw Error('Duplicate reservation');
    const reject = (reason: string) => this.block(id, reason);
    if (this.halted) return reject(this.halted);
    const hard = (this.config.enforcement ?? 'hard') === 'hard';
    const applicable = this.limits(category);
    if (hard && applicable.some(([, limit]) => limit.cost !== undefined) && maximum === undefined)
      return reject('A guaranteed per-call maximum is required for a hard cost budget');
    const units = maximum === undefined ? 0n : costUnits(maximum, 'up');
    for (const [scope, limit] of applicable) {
      if (limit.modelCalls !== undefined && scope.calls >= limit.modelCalls)
        return reject('Model call budget exhausted');
      if (limit.cost !== undefined) {
        const cap = costUnits(limit.cost, 'down');
        if (hard ? scope.spent + scope.pending + units > cap : scope.spent >= cap)
          return reject('Cost budget exhausted');
      }
    }
    for (const [scope] of applicable) {
      scope.calls++;
      if (hard) scope.pending += units;
    }
    this.reservations.set(id, {
      category,
      maximum: hard ? units : 0n,
      guaranteed: hard && maximum !== undefined,
      dispatched: false,
      settled: false,
    });
  }
  private block(id: string, reason: string): never {
    this.blocked.push({ id, reason });
    throw new BudgetBlockedError(reason);
  }
  dispatch(id: string) {
    const reservation = this.get(id);
    if (this.halted) this.block(id, this.halted);
    if (reservation.settled || reservation.dispatched) throw Error('Reservation is not dispatchable');
    reservation.dispatched = true;
  }
  /** Only a confirmed pre-dispatch cancellation can release a call. */
  cancel(id: string) {
    const reservation = this.get(id);
    if (reservation.dispatched || reservation.settled) throw Error('Reservation cannot be cancelled');
    for (const [scope] of this.limits(reservation.category)) {
      scope.calls--;
      scope.pending -= reservation.maximum;
    }
    reservation.settled = true;
  }
  /** Unknown dispatched outcomes keep their hard reservation indefinitely. */
  settle(id: string, cost?: number) {
    const reservation = this.get(id);
    if (!reservation.dispatched) throw Error('Reservation was not dispatched');
    if (reservation.settled) return;
    reservation.settled = true;
    const charge = cost === undefined ? undefined : costUnits(cost, 'up');
    const violated = reservation.guaranteed && charge !== undefined && charge > reservation.maximum;
    if (violated) this.halted = 'Hard cost guarantee violated';
    for (const [scope] of this.limits(reservation.category)) {
      if (charge === undefined) {
        scope.missing++;
        // Keep the maximum pending after an uncertain dispatch.
      } else {
        scope.pending -= reservation.maximum;
        scope.spent += charge;
      }
    }
    if (violated) throw Error('Hard cost guarantee violated');
  }
  halt(reason: string) {
    this.halted ??= reason;
  }
  private get(id: string) {
    const reservation = this.reservations.get(id);
    if (!reservation) throw Error('Unknown reservation');
    return reservation;
  }
  snapshot() {
    const scope = (name: 'overall' | BudgetCategory, limit: RunBudgetLimit) => {
      const s = this.scopes[name];
      const cap = limit.cost === undefined ? undefined : costUnits(limit.cost, 'down');
      return {
        calls: s.calls,
        modelCallsLimit: limit.modelCalls ?? null,
        spentUnits: String(s.spent),
        pendingUnits: String(s.pending),
        costLimitUnits: cap === undefined ? null : String(cap),
        missingCosts: s.missing,
        overrunUnits: String(cap !== undefined && s.spent > cap ? s.spent - cap : 0n),
      };
    };
    return {
      enforcement: this.config.enforcement ?? 'hard',
      overall: scope('overall', this.config),
      agent: scope('agent', this.config.agent ?? {}),
      evaluator: scope('evaluator', this.config.evaluator ?? {}),
      blocked: [...this.blocked],
      appeals: { ...this.appeals, limit: this.config.maxAppeals ?? null },
      halted: this.halted ?? null,
    };
  }
}
