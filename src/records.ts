import { createHash } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import { z } from 'zod';
import { tokenFields, usageCoverage, type TokenCounts, type TokenField } from './internal.js';

export class EvidenceError extends Error {
  readonly diagnostic;

  constructor(path: string, reason: string) {
    const hint = reason === 'negative zero'
      ? 'Use 0 instead of -0.'
      : reason === 'undefined'
        ? 'Omit undefined optional properties or use null, including for array items.'
        : 'Use plain JSON data with finite numbers and no circular references.';
    super('Unsupported evidence at ' + path + ': ' + reason + '. ' + hint);
    this.name = 'EvidenceError';
    this.diagnostic = { code: 'EVIDENCE_SERIALIZATION', path, reason, hint } as const;
  }
}

/**
 * The `EvidenceError` that `error` is or was caused by, following `cause` links. Stops at cycles,
 * non-objects and throwing getters, so it never fails on malformed errors.
 */
export function evidenceErrorOf(error: unknown): EvidenceError | undefined {
  const seen = new Set<unknown>();
  for (let current = error; current && typeof current === 'object' && !seen.has(current); ) {
    if (current instanceof EvidenceError) return current;
    seen.add(current);
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// `$.name` for identifier-like keys, otherwise `$["a.b"]`, so distinct keys never share a path.
const plainKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export function snapshot<T>(value: T): T {
  const active = new WeakSet<object>();
  function copy(v: unknown, path: string): unknown {
    const invalid = (reason: string): never => {
      throw new EvidenceError(path, reason);
    };
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return invalid('non-finite number');
      return Object.is(v, -0) ? invalid('negative zero') : v;
    }
    if (!v || typeof v !== 'object') return invalid(typeof v);
    if (types.isProxy(v)) return invalid('proxy');
    if (active.has(v)) return invalid('circular reference');
    const array = Array.isArray(v),
      proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      return invalid('expected plain object or array');
    active.add(v);
    const keys = Reflect.ownKeys(v);
    if (array && keys.length !== v.length + 1) return invalid('sparse or extended array');
    const entries: [string, unknown][] = [];
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || (array && key !== String(entries.length)))
        return invalid('symbol or non-index array key');
      const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
      if (!descriptor.enumerable || !('value' in descriptor))
        return invalid('hidden property or accessor ' + key);
      const child = array || plainKey.test(key) ? path + '.' + key : path + '[' + JSON.stringify(key) + ']';
      entries.push([key, copy(descriptor.value, child)]);
    }
    active.delete(v);
    return Object.freeze(array ? entries.map((e) => e[1]) : Object.fromEntries(entries));
  }
  return copy(value, '$') as T;
}
export function fingerprint(value: unknown): string {
  return createHash('sha256')
    .update(
      JSON.stringify(snapshot(value), (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest('hex');
}
const text = z.string().trim().min(1),
  count = z.int().nonnegative(),
  amount = z.number().nonnegative(),
  time = z.iso.datetime(),
  nullable = text.nullable();
const payload = z
  .unknown()
  .refine((value): boolean => value !== undefined, 'missing payload')
  .meta({ redaction: 'dynamic' });
const dictionary = z.record(z.string(), z.unknown()).meta({ redaction: 'dynamic' });
const coverage = z.enum(['complete', 'partial', 'unavailable']);
export type Coverage = z.infer<typeof coverage>;
export const capabilitySchema = z.strictObject({
  tools: coverage,
  models: coverage,
  usage: coverage.optional(),
  memory: coverage.optional(),
  messages: coverage.optional(),
  conversation: z.boolean().optional(),
  cancellation: z.boolean().optional(),
  streaming: z.boolean().optional(),
  interceptTools: z.boolean().optional(),
  interceptModels: z.boolean().optional(),
  live: z.boolean().optional(),
});
export type Capabilities = z.infer<typeof capabilitySchema>;
const errorSchema = z.strictObject({ name: z.string(), message: z.string(), stack: z.string().optional() });
export type SerializedError = z.infer<typeof errorSchema>;
/** The message of any thrown value, safe for values that can't be printed. */
export function errorMessage(value: unknown) {
  return serializeError(value).message;
}
export function serializeError(value: unknown): SerializedError {
  try {
    if (value instanceof Error)
      return {
        name: String(value.name),
        message: String(value.message),
        ...(typeof value.stack === 'string' ? { stack: value.stack } : {}),
      };
    return { name: 'ThrownValue', message: String(value) };
  } catch {
    return { name: 'ThrownValue', message: '[unprintable thrown value]' };
  }
}
const tokenShape = {
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  cachedTokens: count.optional(),
  reasoningTokens: count.optional(),
};
export const usageSchema = z
  .strictObject({
    ...tokenShape,
    tokens: count.optional(),
    cost: amount.optional(),
    source: z.enum(['provider', 'estimate']).optional(),
    pricing: text.optional(),
    model: text.optional(),
    version: text.optional(),
  })
  .overwrite((u) =>
    u.tokens === undefined && u.inputTokens !== undefined && u.outputTokens !== undefined
      ? { ...u, tokens: u.inputTokens + u.outputTokens }
      : u,
  )
  .refine((u) => u.tokens === undefined || Number.isSafeInteger(u.tokens), 'Invalid token total')
  .refine(
    (u) => u.cachedTokens === undefined || u.inputTokens === undefined || u.cachedTokens <= u.inputTokens,
    'Cached tokens exceed input tokens',
  )
  .refine(
    (u) => u.reasoningTokens === undefined || u.outputTokens === undefined || u.reasoningTokens <= u.outputTokens,
    'Reasoning tokens exceed output tokens',
  )
  .refine(
    (u) => u.cost === undefined || (!!u.source && (u.source !== 'estimate' || !!u.pricing)),
    'Cost requires a source and estimates require pricing',
  );
export type Usage = z.infer<typeof usageSchema>;
export const messageSchema = z.strictObject({
  role: z.enum(['user', 'assistant', 'system']),
  content: payload,
});
export type Message = z.infer<typeof messageSchema>;
const toolCall = z.strictObject({ name: z.string().trim().min(1), input: dictionary });
export const responseSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string().refine((s) => !!s.trim()) }),
  toolCall.extend({ type: z.literal('tool_call') }),
  z.strictObject({ type: z.literal('tool_calls'), calls: z.array(toolCall).min(1) }),
]);
export type ModelResponse = z.infer<typeof responseSchema>;
const base = {
  id: text,
  runId: text,
  sequence: z.int().positive(),
  timestamp: time,
  turnId: nullable,
  parentId: nullable,
};
const operation = { ...base, operationId: text },
  tool = { ...operation, name: text };
export const eventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('agent.started'), input: payload }),
  z.strictObject({ ...base, type: z.literal('agent.completed'), result: payload.optional() }),
  z.strictObject({ ...base, type: z.literal('agent.failed'), error: errorSchema }),
  z.strictObject({ ...base, type: z.literal('message'), message: messageSchema }),
  z.strictObject({ ...base, type: z.literal(['memory.read', 'memory.write']), name: text, result: payload }),
  z.strictObject({ ...base, type: z.literal('output'), result: payload }),
  z.strictObject({ ...tool, type: z.literal('tool.requested'), input: payload }),
  z.strictObject({ ...tool, type: z.literal('tool.started') }),
  z.strictObject({ ...tool, type: z.literal('tool.succeeded'), result: payload }),
  z.strictObject({
    ...tool,
    type: z.literal(['tool.failed', 'tool.cancelled', 'tool.blocked']),
    error: errorSchema,
  }),
  z.strictObject({ ...operation, type: z.literal('model.requested'), input: payload }),
  z.strictObject({
    ...operation,
    type: z.literal('model.responded'),
    result: responseSchema,
    usage: usageSchema,
  }),
  z.strictObject({
    ...operation,
    type: z.literal('model.failed'),
    error: errorSchema,
    dispatched: z.literal(false).optional(),
  }),
]);
export type AgentEvent = Readonly<z.infer<typeof eventSchema>>;
/** A value the test read after the agent finished, such as a database row. Judges can cite it by ID. */
export const stateEntrySchema = z.strictObject({ id: text, name: text, observedAt: time, value: payload });
export type StateEntry = Readonly<z.infer<typeof stateEntrySchema>>;
export type EventType = AgentEvent['type'];
type Strip<T> = T extends unknown ? Omit<T, keyof typeof base> : never;
export type Observation = Strip<AgentEvent>;
export const metadataSchema = z.strictObject({
  application: nullable,
  gitCommit: nullable,
  testHash: nullable,
  fixtureHash: nullable,
  lockHash: nullable,
  agentHash: nullable,
  promptHash: nullable,
  requestedModel: nullable,
  modelVersion: nullable,
  sampling: z.record(z.string(), z.number()).meta({ redaction: 'dynamic' }).nullable(),
  tools: z.array(text).nullable(),
  toolDefinitions: z.record(z.string(), dictionary).meta({ redaction: 'dynamic' }).nullable(),
  seed: z.union([z.string(), z.int()]).nullable(),
});
export type Metadata = z.infer<typeof metadataSchema>;
export const unknownMetadata: Metadata = {
  application: null,
  gitCommit: null,
  testHash: null,
  fixtureHash: null,
  lockHash: null,
  agentHash: null,
  promptHash: null,
  requestedModel: null,
  modelVersion: null,
  sampling: null,
  tools: null,
  toolDefinitions: null,
  seed: null,
};
const source = z.enum(['mock', 'live']);
/**
 * Records with state are version 3, so Circuit 0.6.0 and older reject them as an unsupported
 * version instead of failing on an unknown field. Records without state stay at 2. Older
 * strict readers still reject version 2 records that carry the new usage fields or `dispatched: false`. 0.6.0 wrote state at version 2, so a version 2 record may still carry state.
 */
export const RECORD_VERSIONS = [2, 3] as const;
export function recordVersion(state: readonly StateEntry[] | undefined) {
  return state ? 3 : 2;
}
export function isRecordVersion(value: unknown): value is (typeof RECORD_VERSIONS)[number] {
  return (RECORD_VERSIONS as readonly unknown[]).includes(value);
}
export const executionSchema = z.strictObject({
  schemaVersion: z.literal(RECORD_VERSIONS),
  id: text,
  testId: text,
  trialId: text,
  trial: z.int().positive(),
  turnId: nullable,
  mode: z.enum(['mock', 'live', 'replay']),
  input: payload.optional(),
  inputAvailable: z.boolean(),
  output: payload.optional(),
  outputAvailable: z.boolean(),
  status: z.enum(['completed', 'failed', 'cancelled', 'timed_out']),
  startedAt: time,
  finishedAt: time,
  error: errorSchema.optional(),
  coverage: z.strictObject({
    output: coverage,
    tools: coverage,
    models: coverage,
    memory: coverage,
    messages: coverage,
    usage: coverage,
  }),
  metrics: z.strictObject({
    durationMs: amount,
    modelCalls: count.nullable(),
    toolCalls: count.nullable(),
    steps: count.nullable(),
    ...tokenShape,
    tokens: count.nullable(),
    cost: amount.nullable(),
  }),
  provenance: z.strictObject({
    ...metadataSchema.shape,
    adapter: text,
    framework: text,
    source,
    replayOf: nullable,
    capabilities: capabilitySchema,
    redacted: z.boolean(),
  }),
  events: z.array(eventSchema).min(1),
  state: z.array(stateEntrySchema).min(1).optional(),
});
type RecordShape = z.infer<typeof executionSchema>;
export type Execution<I = unknown, O = unknown> = Readonly<
  Omit<RecordShape, 'input' | 'output' | 'events' | 'state' | 'metrics' | 'coverage' | 'provenance'> & {
    input?: I;
    output?: O;
    events: readonly AgentEvent[];
    /** What the run's `state` option read after the agent finished. Absent when it wasn't set. */
    state?: readonly StateEntry[];
    metrics: Readonly<RecordShape['metrics']>;
    coverage: Readonly<RecordShape['coverage']>;
    provenance: Readonly<RecordShape['provenance']>;
  }
>;
/** What evidence an ID names: an event, or a state entry. Only events can establish an action. */
export type Cited = { readonly event: AgentEvent } | { readonly state: StateEntry };
/** The IDs a judge or matcher may cite in a record: its events' and its state's. */
export function citableIds(record: Execution): string[] {
  return [...record.events, ...(record.state ?? [])].map((x) => x.id);
}
/** Finds the evidence an ID names in a record. Citable IDs are its events' and its state's. */
export function citedIn(record: Execution, id: string): Cited | undefined {
  const event = record.events.find((e) => e.id === id);
  if (event) return { event };
  const state = record.state?.find((s) => s.id === id);
  return state ? { state } : undefined;
}
export type CompletedExecution<I = unknown, O = unknown> = Execution<I, O> & {
  readonly status: 'completed';
  readonly input: I;
  readonly output: O;
};
export function metrics(events: readonly AgentEvent[], caps: Capabilities, durationMs: number) {
  const models = events.filter((e) => e.type === 'model.requested').length;
  const responses = events.filter((e) => e.type === 'model.responded');
  // Older failures lack dispatch evidence, so treat their usage as unknown.
  const blocked = events.filter((e) => e.type === 'model.failed' && e.dispatched === false).length;
  const sum = (field: 'tokens' | 'cost' | TokenField) =>
    caps.models === 'complete' &&
    models > 0 &&
    responses.length === models - blocked &&
    responses.every((e) => e.usage[field] !== undefined)
      ? responses.reduce((n, e) => n + e.usage[field]!, 0)
      : null;
  const breakdown: TokenCounts = {};
  if (responses.length) {
    for (const field of tokenFields) {
      const value = sum(field);
      if (value !== null) breakdown[field] = value;
    }
  }
  return {
    ...breakdown,
    durationMs,
    modelCalls: caps.models === 'complete' ? models : null,
    toolCalls: caps.tools === 'complete' ? events.filter((e) => e.type === 'tool.requested').length : null,
    steps: caps.models === 'complete' ? models : null,
    tokens: sum('tokens'),
    cost: sum('cost'),
  };
}
export function validateExecution(raw: unknown): Execution {
  const data = snapshot(raw);
  if (!isRecordVersion((data as Execution)?.schemaVersion))
    throw new Error('Unsupported or invalid execution artifact version.');
  const parsed = executionSchema.safeParse(data);
  if (!parsed.success)
    throw new Error(
      'Invalid execution artifact: ' +
        parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join(', '),
    );
  const r = data as Execution,
    cap = r.provenance.capabilities;
  function check(ok: unknown, why: string): asserts ok {
    if (!ok) throw new Error('Invalid execution artifact: ' + why);
  }
  const end = r.events.at(-1)!,
    first = r.events[0]!,
    success = r.status === 'completed';
  check(
    r.mode === 'replay'
      ? r.provenance.replayOf === r.id
      : r.mode === r.provenance.source && r.provenance.replayOf === null,
    'provenance',
  );
  check(r.provenance.source !== 'live' || !success || cap.live, 'undeclared live adapter');
  check(
    r.inputAvailable === Object.hasOwn(r, 'input') &&
      r.outputAvailable === Object.hasOwn(r, 'output') &&
      r.coverage.output === (r.outputAvailable ? 'complete' : 'unavailable'),
    'availability',
  );
  check(
    success
      ? end.type === 'agent.completed' &&
          !r.error &&
          r.inputAvailable &&
          isDeepStrictEqual(end.result, r.output)
      : end.type === 'agent.failed' &&
          !!r.error &&
          isDeepStrictEqual(r.error, end.error) &&
          !r.outputAvailable,
    'status',
  );
  check(
    r.inputAvailable
      ? first.type === 'agent.started' && isDeepStrictEqual(first.input, r.input)
      : r.events.length === 1 && !success,
    'input',
  );
  const ids = new Map<string, AgentEvent>(),
    ops = new Map<string, AgentEvent>();
  let previous = Date.parse(r.startedAt);
  for (const [i, e] of r.events.entries()) {
    const stamp = Date.parse(e.timestamp);
    check(
      e.runId === r.id &&
        e.turnId === r.turnId &&
        !ids.has(e.id) &&
        e.sequence === i + 1 &&
        stamp >= previous &&
        stamp <= Date.parse(r.finishedAt),
      'event ID, turn, sequence or timestamp',
    );
    previous = stamp;
    check(i === 0 ? e.parentId === null : !!e.parentId && ids.has(e.parentId), 'event parent');
    if (e.type === 'agent.started') check(i === 0, 'duplicate start');
    if (e.type.startsWith('tool.')) check(cap.tools !== 'unavailable', 'missing tool coverage');
    if (e.type.startsWith('model.')) check(cap.models !== 'unavailable', 'missing model coverage');
    if (e.type.startsWith('memory.'))
      check(cap.memory && cap.memory !== 'unavailable', 'missing memory coverage');
    if (e.type === 'message')
      check(cap.messages && cap.messages !== 'unavailable', 'missing message coverage');
    if (e.type === 'agent.completed' || (e.type === 'agent.failed' && i > 0))
      check(e.parentId === first.id, 'agent parent');
    if (e.type === 'agent.failed' || e.type === 'agent.completed') check(e === end, 'premature termination');
    if ('operationId' in e) {
      const prior = ops.get(e.operationId);
      if (e.type === 'tool.requested' || e.type === 'model.requested') check(!prior, 'duplicate operation');
      else {
        check(prior && e.parentId === prior.id, 'operation parent');
        if ('name' in e)
          check(
            'name' in prior &&
              e.name === prior.name &&
              (e.type === 'tool.started' || e.type === 'tool.blocked'
                ? prior.type === 'tool.requested'
                : prior.type === 'tool.started'),
            'tool lifecycle',
          );
        else check(prior.type === 'model.requested', 'model lifecycle');
      }
      ops.set(e.operationId, e);
    }
    if (e.type === 'model.responded' && e.usage.cost !== undefined)
      check(!!e.usage.source, 'unknown cost source');
    ids.set(e.id, e);
  }
  for (const e of ops.values())
    check(!e.type.endsWith('.requested') && e.type !== 'tool.started', 'unfinished operation');
  check(r.schemaVersion === 2 || !!r.state, 'a version 3 record needs state');
  const stateIds = new Set<string>(),
    names = new Set<string>(),
    finished = Date.parse(r.finishedAt);
  for (const entry of r.state ?? []) {
    check(
      !ids.has(entry.id) &&
        !stateIds.has(entry.id) &&
        !names.has(entry.name) &&
        Date.parse(entry.observedAt) >= finished,
      'state ID, name or time',
    );
    stateIds.add(entry.id);
    names.add(entry.name);
  }
  for (const key of ['tools', 'models', 'messages', 'memory'] as const)
    check(r.coverage[key] === (cap[key] ?? 'unavailable'), 'coverage ' + key);
  check(isDeepStrictEqual(metrics(r.events, cap, r.metrics.durationMs), r.metrics), 'metrics');
  check(r.coverage.usage === usageCoverage(r.metrics), 'usage coverage');
  return r;
}
