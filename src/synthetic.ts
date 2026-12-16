// Builds a minimal execution record from a short input, output and tool calls, so a judge can
// grade an output that was never recorded. The record is deterministic: the same content and ID
// always give the same record, so calibration reports can compare runs by recording hash.
import { usageCoverage } from './internal.js';
import {
  metrics,
  unknownMetadata,
  validateExecution,
  type Capabilities,
  type CompletedExecution,
} from './records.js';

/** A tool call in a synthetic record. It succeeded with `result`, or failed with `error`. */
export interface SyntheticToolCall {
  name: string;
  input?: Record<string, unknown>;
  result?: unknown;
  /** Set when the call failed. The record then shows a failed tool event. */
  error?: string;
}

export interface SyntheticRecordOptions<I = unknown, O = unknown> {
  /** The record's ID and the prefix of its event IDs. Letters, digits, `.`, `_` and `-`. Default `synthetic`. */
  id?: string;
  input: I;
  output: O;
  /** Tool calls the agent made before it answered, in order. */
  toolCalls?: readonly SyntheticToolCall[];
}

/** Every event carries this time, so the record doesn't change between runs. */
const epoch = '2000-01-01T00:00:00.000Z';
const capabilities: Capabilities = { tools: 'complete', models: 'unavailable' };

/** Wraps an input, an output and optional tool calls into a valid execution record. */
export function syntheticRecord<I, O>(options: SyntheticRecordOptions<I, O>): CompletedExecution<I, O> {
  const id = options.id ?? 'synthetic';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id))
    throw Error('A synthetic record ID uses letters, digits, ".", "_" and "-".');
  if (options.input === undefined || options.output === undefined)
    throw Error('A synthetic record needs an input and an output.');
  const events: Record<string, unknown>[] = [];
  const add = (event: Record<string, unknown>, parentId: string | null) => {
    const sequence = events.length + 1;
    const eventId = `${id}-e${sequence}`;
    events.push({ id: eventId, runId: id, sequence, timestamp: epoch, turnId: null, parentId, ...event });
    return eventId;
  };
  const started = add({ type: 'agent.started', input: options.input }, null);
  for (const [index, call] of (options.toolCalls ?? []).entries()) {
    const tool = { name: call.name, operationId: `${id}-tool${index + 1}` };
    const requested = add({ type: 'tool.requested', ...tool, input: call.input ?? {} }, started);
    const running = add({ type: 'tool.started', ...tool }, requested);
    if (call.error !== undefined)
      add({ type: 'tool.failed', ...tool, error: { name: 'Error', message: call.error } }, running);
    else add({ type: 'tool.succeeded', ...tool, result: call.result ?? null }, running);
  }
  add({ type: 'agent.completed', result: options.output }, started);
  const summary = metrics(events as never, capabilities, 0);
  return validateExecution({
    schemaVersion: 2,
    id,
    testId: id,
    trialId: id,
    trial: 1,
    turnId: null,
    mode: 'mock',
    status: 'completed',
    startedAt: epoch,
    finishedAt: epoch,
    events,
    inputAvailable: true,
    input: options.input,
    outputAvailable: true,
    output: options.output,
    coverage: {
      tools: capabilities.tools,
      models: capabilities.models,
      output: 'complete',
      memory: 'unavailable',
      messages: 'unavailable',
      usage: usageCoverage(summary),
    },
    metrics: summary,
    provenance: {
      ...unknownMetadata,
      adapter: 'synthetic',
      // No version here, so upgrading Circuit doesn't change the recording hash.
      framework: 'circuit-cli',
      capabilities,
      source: 'mock',
      replayOf: null,
      redacted: false,
    },
  }) as CompletedExecution<I, O>;
}
