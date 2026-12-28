import { BudgetError } from '../budget-ledger.js';
import { evidenceErrorOf } from '../records.js';

/**
 * Where an execution failure came from. `agent` means the agent's own code threw or timed out.
 * `infrastructure` means an outage: an `InfrastructureError`, a network failure,
 * an HTTP 429 or 5xx from a model call, unless the adapter's `isInfrastructure` says otherwise. `harness` means
 * Circuit or the run around the agent failed: invalid run options, cancellation from outside, or a
 * run budget the agent didn't own. `evidence` means strict JSON capture failed. `budget` means the run
 * reached its `budget` or `testBudget`. `interruption` means generation stopped prematurely.
 */
export type FailureOrigin = 'interruption' | 'agent' | 'infrastructure' | 'harness' | 'evidence' | 'budget';

/** A fault that ends an execution, even if the agent catches the error. */
export interface Fault {
  error: Error;
  /** Known for faults of the harness, the evidence and budgets. The others are judged like agent errors. */
  origin?: Exclude<FailureOrigin, 'agent' | 'infrastructure'>;
  /** It arrived once a timeout or cancellation had already ended the run. */
  afterAbort: boolean;
}

/** Holds an execution's first fault. Later faults never replace it. */
export class Faults {
  first?: Fault;

  constructor(private readonly signal: AbortSignal) {}

  /** The first fault, if it explains the failure better than a timeout or cancellation does. */
  get primary(): Fault | undefined {
    return this.first?.afterAbort ? undefined : this.first;
  }

  add(error: unknown, origin?: Fault['origin']) {
    this.first ??= { error: error as Error, origin, afterAbort: this.signal.aborted };
  }

  /** Mandatory capture failed: the execution can't succeed even if the agent catches the error. */
  captureFailed(error: unknown) {
    if (evidenceErrorOf(error)) this.add(error, 'evidence');
  }

  /** Throws `error`. A budget stop ends the execution even if the agent catches it. */
  budgetStop(error: unknown): never {
    if (error instanceof BudgetError) this.add(error, 'budget');
    throw error;
  }

  /** Runs a step of the harness, such as asking the run budget. Its failure isn't the agent's. */
  async harnessStep<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (error) {
      this.add(error, 'harness');
      throw error;
    }
  }
}
