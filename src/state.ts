// Reading what an agent was meant to change, after it has finished. Kept apart from runAgent,
// which only decides when to read; this module decides how, and what counts as a valid value.
import { randomUUID } from 'node:crypto';
import type { MaybePromise } from './controllers.js';
import { raceAbort } from './internal.js';
import { errorMessage, snapshot, stateEntrySchema, type StateEntry } from './records.js';

/** Returns named values to record beside the trace. `signal` aborts when the read runs out of time. */
export type StateReader = (signal: AbortSignal) => MaybePromise<Readonly<Record<string, unknown>>>;

interface ReadOptions {
  /** The run's end, so every entry is observed no earlier. */
  finishedAt: string;
  /** The read's own deadline in milliseconds: the run's timeout, started afresh. */
  timeout?: number;
  /** The caller's signal, which also cancels the read. */
  signal?: AbortSignal;
}

/** Reads state under its own deadline and the caller's signal, and turns it into entries. */
export async function readState(read: StateReader, options: ReadOptions): Promise<StateEntry[] | undefined> {
  const values = await bounded(read, options);
  if (!isPlainObject(values)) throw Error('state must return a plain object of named values.');
  const observedAt = new Date(Math.max(Date.now(), Date.parse(options.finishedAt))).toISOString();
  const entries = Object.entries(values).map(([name, value]) => entry(name, value, observedAt));
  return entries.length ? entries : undefined;
}

async function bounded(read: StateReader, { timeout, signal: external }: ReadOptions) {
  const deadline = new AbortController();
  const timer =
    timeout === undefined
      ? undefined
      : setTimeout(() => deadline.abort(Error('state timed out after ' + timeout + 'ms')), timeout);
  const signal = external ? AbortSignal.any([external, deadline.signal]) : deadline.signal;
  try {
    signal.throwIfAborted();
    return await raceAbort(Promise.resolve().then(() => read(signal)), signal);
  } finally {
    clearTimeout(timer);
    if (!deadline.signal.aborted) deadline.abort(Error('state read has ended.'));
  }
}

/** A Map, class instance or Date would otherwise pass as an object with no entries. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function entry(name: string, value: unknown, observedAt: string): StateEntry {
  try {
    // A lookup that finds nothing is worth recording too. Nested values must already be JSON.
    const captured = snapshot(value === undefined ? null : value);
    return stateEntrySchema.parse({ id: randomUUID(), name, observedAt, value: captured });
  } catch (error) {
    throw Error('state ' + JSON.stringify(name) + ': ' + errorMessage(error));
  }
}
