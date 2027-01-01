import { randomUUID } from 'node:crypto';
import { admitCall, chargeAll, type BudgetLedger } from '../budget-ledger.js';
import type { ModelReply } from '../controllers.js';
import type { OutageDetector } from '../outages.js';
import { responseSchema, serializeError, snapshot, usageSchema, type ModelResponse, type Usage } from '../records.js';
import { countedCost, type RunBudget } from '../run-budget.js';
import type { CallScope } from './calls.js';
import type { LiveCalls } from './live-calls.js';

type Provider = (signal: AbortSignal) => Promise<ModelReply>;

/** What one call has cost so far, and which budgets know about it. */
interface Bill {
  usage?: Usage;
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
    private readonly live: LiveCalls,
  ) {
    this.ledgers = [...(scope.env.budgets ?? [])];
  }

  async call(prompt: unknown, provider?: Provider, onUsage?: (usage: Readonly<Usage>) => void): Promise<ModelResponse> {
    const { env, signal, recorder, faults } = this.scope;
    // Steps for the run budget are awaited only with one, so that a call doesn't settle later without it.
    const { runBudget } = env;
    const operationId = randomUUID();
    const request = recorder.record({ type: 'model.requested', operationId, input: prompt });
    let dispatched = false,
      responded = false;
    const bill: Bill = { charged: false, runCharged: false };
    const failed = (error: unknown) =>
      recorder.record(
        {
          type: 'model.failed',
          operationId,
          error: serializeError(error),
          ...(bill.usage && { usage: bill.usage }),
          ...(!dispatched && { dispatched: false as const }),
        },
        request,
      );
    recorder.begin(operationId, failed);
    let release = () => {};
    try {
      release = await admitCall(this.ledgers, signal, this.maximumCost).catch((error) => faults.budgetStop(error));
      // A provider that ignores the signal must not hold up the test's next execution.
      signal.addEventListener('abort', release, { once: true });
      signal.throwIfAborted();
      if (runBudget) await faults.harnessStep(async () => runBudget.start());
      signal.throwIfAborted();
      dispatched = true;
      const { result, usage } = await this.dispatch(prompt, provider, bill);
      if (runBudget) await this.chargeRun(runBudget, usage, bill);
      this.lastEventId = recorder.record({ type: 'model.responded', operationId, result, usage }, request);
      responded = true;
      this.charge(usage, bill);
      onUsage?.(Object.freeze(usage));
      return result;
    } catch (error) {
      this.chargeFailure(bill);
      if (runBudget) await this.chargeRunFailure(runBudget, bill);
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
      // Without a provider, `invoke` refuses a live call, so nothing is sent.
      const live = mode === 'live' && !!(provider ?? env.model['provider']);
      const reply = await this.ask(
        () => (mode === 'live' && provider ? provider(signal) : env.model.invoke(prompt, signal, mode)),
        live ? this.live : undefined,
      );
      const usage = usageSchema.parse(snapshot(reply.usage ?? {}));
      // SDK adapters defer result parsing until the bill is captured.
      bill.usage = usage;
      signal.throwIfAborted();
      return { usage, result: responseSchema.parse(snapshot(reply.result)) };
    } catch (error) {
      faults.captureFailed(error);
      throw error;
    }
  }

  /** What `send` throws came from the provider, so its HTTP status can be trusted. */
  private async ask(send: () => ModelReply | Promise<ModelReply>, live?: LiveCalls) {
    try {
      live?.send();
      const reply = await send();
      live?.reply();
      return reply;
    } catch (error) {
      this.outages.modelCallFailed(error);
      live?.fail(error);
      throw error;
    }
  }

  private async chargeRun(runBudget: RunBudget, usage: Usage, bill: Bill) {
    const { faults, mode } = this.scope;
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

  /** A reply that failed validation still costs money. Keep the original error. */
  private chargeFailure({ usage, charged }: Bill) {
    if (charged || !usage) return;
    try {
      chargeAll(this.ledgers, usage.cost);
    } catch (stop) {
      this.overrun ??= stop;
    }
  }

  private async chargeRunFailure(runBudget: RunBudget, { usage, runCharged }: Bill) {
    if (runCharged || !usage) return;
    try {
      await runBudget.charge(
        this.scope.mode === 'live' ? countedCost(usage.cost, this.maximumCost) : (usage.cost ?? 0),
      );
    } catch (error) {
      this.scope.faults.add(error, 'harness');
    }
  }
}
