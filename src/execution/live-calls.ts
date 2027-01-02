// Watches the live model calls of one execution, so that a report can tell a missing reply from a wrong answer.
// It decides nothing: verdicts, retries and budgets don't read it.
import type { Environment, ModelController } from '../controllers.js';
import { ModelInterruptedError } from '../internal.js';
import { chain, httpStatus, networkCodes, type ErrorFields } from '../outages.js';
import { EvidenceError } from '../records.js';
import type { CallFailure, UnansweredCalls } from '../unanswered.js';

type Cause = Pick<CallFailure, 'kind' | 'status' | 'code'>;

// The server had the request by then. The other network codes are about the connection.
const timeoutCodes = ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];

/**
 * A field that the error holds as a value. A getter isn't asked: it can answer only once, or change what it says,
 * and then Circuit would judge the error by what is left. Without this field there is less to say, and that's all.
 */
function stored(error: object, key: PropertyKey): unknown {
  try {
    for (let owner: object | null = error, depth = 0; owner && depth < 8; depth++) {
      const found = Object.getOwnPropertyDescriptor(owner, key);
      // The platform's own getter, which has the name of the error from AbortSignal.timeout.
      if (found) return owner === DOMException.prototype ? found.get?.call(error) : found.value;
      owner = Object.getPrototypeOf(owner) as object | null;
    }
  } catch {
    // An error that can't be read shows nothing.
  }
  return undefined;
}

/** By `name` or by class, because the OpenAI and Anthropic SDKs leave the name of their errors at "Error". */
function isOfType(error: ErrorFields, ...types: string[]) {
  const isListed = (name: unknown) => types.includes(name as string);
  if (isListed(stored(error, 'name'))) return true;
  try {
    for (let type = Object.getPrototypeOf(error) as object | null, depth = 0; type && depth < 8; depth++) {
      const made = stored(type, 'constructor');
      if (typeof made === 'function' && isListed(stored(made, 'name'))) return true;
      type = Object.getPrototypeOf(type) as object | null;
    }
  } catch {
    // An error that can't be read shows nothing.
  }
  return false;
}

/** What the error of a live call shows by its status, type or code. Its message proves nothing, so it isn't read. */
function causeOfFailure(error: unknown): Cause {
  const links = chain(error, stored);
  const status = links
    .map((link) => httpStatus(link, stored))
    .find((value) => value !== undefined && value >= 400 && value < 600);
  if (status !== undefined) return { kind: 'rejected', status };
  const code = links
    .map((link) => stored(link, 'code'))
    .find((value): value is string => typeof value === 'string' && networkCodes.has(value));
  const known = code === undefined ? {} : { code };
  const timedOut = links.some((link) => isOfType(link, 'TimeoutError', 'APIConnectionTimeoutError'));
  if (timedOut || (code && timeoutCodes.includes(code))) return { kind: 'timeout', ...known };
  if (code || links.some((link) => isOfType(link, 'APIConnectionError'))) return { kind: 'connection', ...known };
  return { kind: 'unknown' };
}

/** The executions of an attempt that sent a live call. By model controller, as each run has its own environment object. */
const byAttempt = new WeakMap<ModelController, LiveCalls[]>();
const failures = new WeakMap<object, CallFailure>();

export class LiveCalls {
  private sent = 0;
  private replies = 0;
  private waiting = 0;
  private settled = false;
  private readonly causes = new WeakMap<object, Cause>();

  constructor(
    private readonly executionId: string,
    private readonly env: Environment,
  ) {}

  /** A call is on its way to the provider. */
  send() {
    if (this.settled) return;
    if (!this.sent) {
      const executions = byAttempt.get(this.env.model);
      if (executions) executions.push(this);
      else byAttempt.set(this.env.model, [this]);
    }
    this.sent++;
    this.waiting++;
  }

  /** The provider returned, whatever becomes of its reply. */
  reply() {
    if (this.settled) return;
    this.replies++;
    this.waiting--;
  }

  /** The provider threw. An interrupted reply, or one that can't be recorded, is a reply, and says so itself. */
  fail(error: unknown) {
    const isReply = (link: object) => link instanceof ModelInterruptedError || link instanceof EvidenceError;
    if (chain(error, stored).some(isReply)) return this.reply();
    if (this.settled) return;
    this.waiting--;
    if (error && typeof error === 'object') this.causes.set(error, causeOfFailure(error));
  }

  /** Keeps what is known now. Call it before an abort, which makes the calls that still wait fail. */
  settle() {
    this.settled = true;
  }

  /**
   * Notes on `error`, which the execution throws, that a live call is behind it: one that still waited when the
   * execution timed out, or one whose own error is `cause` or led to it.
   */
  explain(error: object, cause: unknown, timedOut: boolean) {
    const found = timedOut
      ? this.waiting > 0 && { kind: 'timeout' as const }
      : chain(cause, stored)
          .map((link) => this.causes.get(link))
          .find((known) => known !== undefined);
    if (found) failures.set(error, { stage: 'model-call', ...found, replies: this.replies });
  }

  get unanswered(): UnansweredCalls[number] | undefined {
    const { executionId, sent: calls, replies } = this;
    return calls > replies ? { executionId, calls, replies } : undefined;
  }
}

/** The live call behind an `ExecutionError`, or undefined when nothing shows one. */
export const callFailureOf = (error: unknown) => (error && typeof error === 'object' ? failures.get(error) : undefined);

/** The executions of an attempt with a live call that got no reply, or undefined when there is none. */
export function unansweredCallsOf({ model }: Environment): UnansweredCalls | undefined {
  const found = (byAttempt.get(model) ?? []).flatMap(({ unanswered }) => unanswered ?? []);
  return found.length ? found : undefined;
}
