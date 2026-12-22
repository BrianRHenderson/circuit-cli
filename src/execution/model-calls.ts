import { randomUUID } from 'node:crypto';
import { admitCall, chargeAll, type BudgetLedger } from '../budget-ledger.js';
import type { ModelReply } from '../controllers.js';
import type { OutageDetector } from '../outages.js';
import { responseSchema, serializeError, snapshot, usageSchema, type ModelResponse, type Usage } from '../records.js';
import { countedCost } from '../run-budget.js';
import type { CallScope } from './calls.js';

type Provider = (signal: AbortSignal) => Promise<ModelReply>;

/** What one call has cost so far, and which budgets know about it. */
interface Bill {
  reported?: number;
  charged: boolean;
  runCharged: boolean;
}

/** Runs an execution's model calls, records them, and holds them to the budgets. */
export class ModelCalls {
  /** The event of the last reply. */
  lastEventId?: string;
  /** A limit passed by a failed call's cost. That call's own error comes first, so this waits. */
  overrun: unknown;
  readonly ledgers: BudgetLedger[];
  /** The highest cost of one call, if the adapter knows it. */
  maximumCost?: number;

  constructor(
    private readonly scope: CallScope,
    private readonly outages: OutageDetector,
  ) {
    this.ledgers = [...(scope.env.budgets ?? [])];
  }

  async call(prompt: unknown, provider?: Provider, onUsage?: (usage: Readonly<Usage>) => void): Promise<ModelResponse> {
    const { signal, recorder, faults } = this.scope;
    const operationId = randomUUID();
    const request = recorder.record({ type: 'model.requested', operationId, input: prompt });
    let dispatched = false,
      responded = false;
    const failed = (error: unknown) =>
      recorder.record(
        {
          type: 'model.failed',
          operationId,
          error: serializeError(error),
          ...(!dispatched && { dispatched: false as const }),
        },
        request,
      );
    recorder.begin(operationId, failed);
    const bill: Bill = { charged: false, runCharged: false };
    let release = () => {};
    try {
      release = await admitCall(this.ledgers, signal, this.maximumCost).catch((error) => faults.budgetStop(error));
      // A provider that ignores the signal must not hold up the test's next execution.
      signal.addEventListener('abort', release, { once: true });
      signal.throwIfAborted();
      await this.startRunCall();
      signal.throwIfAborted();
      dispatched = true;
      const { result, usage } = await this.dispatch(prompt, provider, bill);
      await this.chargeRun(usage, bill);
      this.lastEventId = recorder.record({ type: 'model.responded', operationId, result, usage }, request);
      responded = true;
      this.charge(usage, bill);
      onUsage?.(Object.freeze(usage));
      return result;
    } catch (error) {
      await this.chargeFailure(bill);
      if (!recorder.ended && !responded) failed(error);
      throw error;
    } finally {
      release();
      signal.removeEventListener('abort', release);
      recorder.finish(operationId);
    }
  }

  /** Gets one reply and checks it. Its cost goes on the bill first, because an unusable reply costs the same. */
  private async dispatch(prompt: unknown, provider: Provider | undefined, bill: Bill) {
    const { env, signal, faults, mode } = this.scope;
    try {
      const reply = await this.ask(() =>
        mode === 'live' && provider ? provider(signal) : env.model.invoke(prompt, signal, mode),
      );
      const usage = usageSchema.parse(snapshot(reply.usage ?? {}));
      bill.reported = usage.cost;
      signal.throwIfAborted();
      return { usage, result: responseSchema.parse(snapshot(reply.result)) };
    } catch (error) {
      faults.captureFailed(error);
      throw error;
    }
  }

  /** What `send` throws came from the provider, so its HTTP status can be trusted. */
  private async ask(send: () => ModelReply | Promise<ModelReply>) {
    try {
      return await send();
    } catch (error) {
      this.outages.modelCallFailed(error);
      throw error;
    }
  }

  private async startRunCall() {
    const { env, faults } = this.scope;
    const { runBudget } = env;
    if (runBudget) await faults.harnessStep(async () => runBudget.start());
  }

  private async chargeRun(usage: Usage, bill: Bill) {
    const { env, faults, mode } = this.scope;
    const { runBudget } = env;
    if (!runBudget) return;
    bill.runCharged = true;
    // A scripted reply costs the run nothing unless it says so.
    const cost = mode === 'live' ? countedCost(usage.cost, this.maximumCost) : (usage.cost ?? 0);
    await faults.harnessStep(async () => runBudget.charge(cost));
  }

  private charge(usage: Usage, bill: Bill) {
    bill.charged = true;
    try {
      chargeAll(this.ledgers, usage.cost);
    } catch (error) {
      this.scope.faults.budgetStop(error);
    }
  }

  /** A failed call costs what it reported, or nothing. Its own error matters more than a limit. */
  private async chargeFailure({ reported, charged, runCharged }: Bill) {
    if (reported === undefined) return;
    if (!charged)
      try {
        chargeAll(this.ledgers, reported);
      } catch (stop) {
        this.overrun ??= stop;
      }
    const { env, faults } = this.scope;
    if (env.runBudget && !runCharged)
      try {
        await env.runBudget.charge(reported);
      } catch (error) {
        faults.add(error, 'harness');
      }
  }
}
