import { usageCoverage } from '../internal.js';
import { manifest } from '../package.js';
import {
  metrics,
  recordVersion,
  validateExecution,
  type AgentEvent,
  type Capabilities,
  type Execution,
  type Metadata,
  type SerializedError,
  type StateEntry,
} from '../records.js';

export interface ExecutionParts extends Pick<
  Execution,
  'id' | 'testId' | 'trial' | 'trialId' | 'turnId' | 'mode' | 'status' | 'startedAt' | 'finishedAt'
> {
  durationMs: number;
  events: readonly AgentEvent[];
  state?: readonly StateEntry[];
  /** Absent when the input couldn't be captured. */
  input?: { value: unknown };
  output?: unknown;
  error?: SerializedError;
  adapter: string;
  capabilities: Capabilities;
  metadata: Metadata;
}

/** Puts an ended execution's evidence in one validated record. */
export function buildExecution(parts: ExecutionParts): Execution {
  const { durationMs, events, state, input, output, error, adapter, capabilities, metadata, ...run } = parts;
  const summary = metrics(events, capabilities, durationMs);
  const outputAvailable = run.status === 'completed' && output !== undefined;
  return validateExecution({
    schemaVersion: recordVersion(state),
    ...run,
    events,
    ...(state ? { state } : {}),
    inputAvailable: !!input,
    ...(input ? { input: input.value } : {}),
    outputAvailable,
    ...(outputAvailable ? { output } : {}),
    ...(error ? { error } : {}),
    coverage: {
      tools: capabilities.tools,
      models: capabilities.models,
      output: outputAvailable ? 'complete' : 'unavailable',
      memory: capabilities.memory ?? 'unavailable',
      messages: capabilities.messages ?? 'unavailable',
      usage: usageCoverage(summary),
    },
    metrics: summary,
    provenance: {
      ...metadata,
      adapter,
      framework: manifest.version,
      capabilities,
      source: run.mode,
      replayOf: null,
      redacted: false,
    },
  });
}
