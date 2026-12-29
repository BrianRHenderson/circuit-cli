import { errorInChain, ModelInterruptedError } from '../internal.js';
import type { OutageDetector } from '../outages.js';
import {
  errorMessage,
  evidenceErrorOf,
  serializeError,
  type EvidenceError,
  type Execution,
  type SerializedError,
} from '../records.js';
import type { FailureOrigin, Faults } from './faults.js';

export interface Failure {
  status: Exclude<Execution['status'], 'completed'>;
  /** What was thrown, for the calls that end with it. */
  cause: unknown;
  /** As the record keeps it. */
  error: SerializedError;
  origin: FailureOrigin;
  evidenceError?: EvidenceError['diagnostic'];
  /** The start of the message that the test sees. */
  prefix: string;
}

export interface FailureContext {
  faults: Faults;
  /** `ready` until the adapter runs, `returned` once its result is in. */
  phase: 'ready' | 'executing' | 'returned';
  timedOut: boolean;
  aborted: boolean;
  outages: OutageDetector;
  isInfrastructure?: (error: unknown) => boolean | undefined;
}

/**
 * Explains why an execution ended with `thrown`. The first condition that ended it wins: a fault
 * from before a timeout or cancellation stays the reason, and one from after it never replaces it.
 */
export function explainFailure(thrown: unknown, context: FailureContext): Failure {
  const { faults, phase, timedOut, outages } = context;
  const { primary } = faults;
  const cause = primary ? primary.error : thrown;
  const ended = timedOut ? 'timed_out' : context.aborted ? 'cancelled' : 'failed';
  const status = primary ? 'failed' : ended;
  const evidenceError = evidenceErrorOf(cause)?.diagnostic;
  // Timeouts, cancellation and Circuit's own faults already have an origin, so the rule skips them.
  const agentThrew = phase === 'executing' && ended === 'failed' && !faults.first && !evidenceError;
  const { outage, broken } = outages.judge(cause, agentThrew ? context.isInfrastructure : undefined);
  const error = serializeError(cause);
  if (primary && ended !== 'failed')
    error.message += ' (the execution then ' + (timedOut ? 'timed out' : 'was cancelled') + ')';
  if (broken) error.message += '; isInfrastructure also failed: ' + errorMessage(broken.error);
  const origin = originOf();
  return { status, cause, error, origin, evidenceError, prefix: prefixOf() };

  function originOf(): FailureOrigin {
    // Invalid caller data (input, metadata, history, options) is a harness error, even when the
    // diagnostic is an evidence one. A capture that fails while the agent runs is an evidence error.
    if (phase === 'ready') return 'harness';
    if (primary?.origin) return primary.origin;
    if (evidenceError) return 'evidence';
    if (status === 'cancelled') return 'harness';
    if (errorInChain(cause, ModelInterruptedError)) return 'interruption';
    return outage ? 'infrastructure' : 'agent';
  }
  function prefixOf() {
    if (origin === 'evidence') return 'Evidence error: ';
    return phase === 'ready' && evidenceError ? 'Invalid run options: ' : 'Agent ' + status + ': ';
  }
}
