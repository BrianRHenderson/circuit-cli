import { isDeepStrictEqual } from 'node:util';
import { safeEvidence } from './artifacts.js';
import type { Redaction } from './redaction.js';
import type { AgentEvent, Execution } from './records.js';
import { comparableState, type StateIgnore } from './state-compare.js';

export interface TraceDiffOptions extends Redaction {
  /** State paths to leave out, such as timestamps. See `StateIgnore`. */
  ignoreState?: StateIgnore;
}

export type TraceFinding = {
  path: string;
  /** A `note` says what neither record could observe. Only the other two decide the verdict. */
  kind: 'difference' | 'unknown' | 'note';
  left?: unknown;
  right?: unknown;
  reason?: string;
};
export type TraceDiff = {
  verdict: 'pass' | 'fail' | 'inconclusive';
  findings: TraceFinding[];
};
type Request = Extract<AgentEvent, { type: 'tool.requested' | 'model.requested' }>;
type Operation = {
  request: Request;
  end: AgentEvent;
  parent?: Operation;
  layer: number;
  key: string;
};

function operations(record: Execution): Operation[] {
  const ops = new Map<string, Operation>();
  const eventOp = new Map<string, Operation | undefined>();
  const events = new Map(record.events.map((e) => [e.id, e]));
  for (const e of record.events) {
    if (e.type === 'tool.requested' || e.type === 'model.requested') {
      let parentId = e.parentId,
        parent: Operation | undefined;
      while (parentId && !parent) {
        parent = eventOp.get(parentId);
        parentId = events.get(parentId)?.parentId ?? null;
      }
      const op: Operation = {
        request: e,
        end: e,
        parent,
        layer: 0,
        key: e.type === 'tool.requested' ? `tool:${e.name}` : 'model',
      };
      ops.set(e.operationId, op);
      eventOp.set(e.id, op);
    } else if ('operationId' in e) {
      const op = ops.get(e.operationId)!;
      op.end = e;
      eventOp.set(e.id, op);
    } else eventOp.set(e.id, undefined);
  }
  const all = [...ops.values()];
  // A sibling that finished before this request is a predecessor. Overlapping
  // siblings are concurrent; their completion order does not establish causality.
  for (const op of all) {
    const predecessors = all.filter((p) => p !== op && p.parent === op.parent && p.end.sequence < op.request.sequence);
    op.layer = Math.max(op.parent ? op.parent.layer + 1 : 0, ...predecessors.map((p) => p.layer + 1));
  }
  return all;
}
/** The events without their IDs and times. A reference to another event becomes its position. */
function eventShapes(record: Execution) {
  const positions = new Map<string, number>();
  record.events.forEach((e, i) => {
    positions.set(e.id, i);
    if ('operationId' in e && !positions.has(e.operationId)) positions.set(e.operationId, i);
  });
  return record.events.map(
    ({ id: _id, runId: _runId, turnId: _turnId, timestamp: _timestamp, sequence: _sequence, ...e }) => ({
      ...e,
      parentId: e.parentId && positions.get(e.parentId),
      ...('operationId' in e ? { operationId: positions.get(e.operationId) } : {}),
    }),
  );
}

type Observation = { sequence: number; value: unknown };

/** What the adapter reported besides tool and model calls, in order, by the coverage it falls under. */
function observations(record: Execution) {
  const found = { messages: [] as Observation[], memory: [] as Observation[], output: [] as Observation[] };
  for (const e of record.events) {
    const { sequence } = e;
    if (e.type === 'message') found.messages.push({ sequence, value: e.message });
    else if (e.type === 'output') found.output.push({ sequence, value: e.result });
    else if (e.type === 'memory.read' || e.type === 'memory.write')
      found.memory.push({ sequence, value: { type: e.type, name: e.name, result: e.result } });
  }
  return found;
}

/**
 * True when some call surely ended before one observation and started after the other. Calls that
 * overlap an observation don't count, because their timing can vary between runs.
 */
function movedPastCall(a: Observation, callsA: Operation[], b: Observation, callsB: Operation[]) {
  const before = (o: Observation, calls: Operation[]) => calls.filter((op) => op.end.sequence < o.sequence).length;
  const after = (o: Observation, calls: Operation[]) => calls.filter((op) => op.request.sequence > o.sequence).length;
  return [...new Set(callsA.map((op) => op.key))].some((key) => {
    const x = callsA.filter((op) => op.key === key),
      y = callsB.filter((op) => op.key === key);
    // With equal numbers of calls, a sum above that number means that the two groups share one.
    return x.length === y.length && Math.max(before(a, x) + after(b, y), after(a, x) + before(b, y)) > x.length;
  });
}

function hasMask(value: unknown): boolean {
  return typeof value === 'string'
    ? value.includes('[REDACTED]')
    : !!value && typeof value === 'object' && Object.entries(value).some(([k, v]) => hasMask(k) || hasMask(v));
}
function observable(op: Operation) {
  const end = op.end;
  return {
    input: op.request.input,
    status: end.type,
    ...('result' in end ? { result: end.result } : {}),
    ...('error' in end ? { error: end.error } : {}),
    ...('usage' in end ? { usage: end.usage } : {}),
  };
}

/** Compare validated, redacted executions without invoking an adapter. */
export function compareTraces(leftRaw: Execution, rightRaw: Execution, options?: TraceDiffOptions): TraceDiff {
  const left = safeEvidence(leftRaw, options),
    right = safeEvidence(rightRaw, options);
  const findings: TraceFinding[] = [];
  const unknown = (path: string, reason: string) => findings.push({ path, kind: 'unknown', reason });
  const compare = (a: unknown, b: unknown, path: string): void => {
    if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
      if (keys.some(hasMask)) {
        unknown(path, 'redacted object keys');
        return;
      }
      for (const key of keys)
        compare((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
    } else if (hasMask(a) || hasMask(b)) unknown(path, 'redacted evidence');
    else if (!isDeepStrictEqual(a, b)) findings.push({ path, kind: 'difference', left: a, right: b });
  };
  const first = () => findings.some((f) => f.kind === 'difference');
  const bothComplete = (key: keyof Execution['coverage']) =>
    left.coverage[key] === 'complete' && right.coverage[key] === 'complete';
  /** The same gap in both records can't be the reason that they look alike, so it doesn't block a pass. */
  const checkCoverage = (key: keyof Execution['coverage']) => {
    if (bothComplete(key)) return;
    if (left.coverage[key] === right.coverage[key])
      findings.push({ path: `coverage.${key}`, kind: 'note', reason: `${left.coverage[key]} in both records` });
    else unknown(`coverage.${key}`, 'coverage differs');
  };
  const compareObservations = () => {
    const a = observations(left),
      b = observations(right);
    const callsA = operations(left),
      callsB = operations(right);
    for (const key of ['messages', 'memory', 'output'] as const) {
      const path = `events.${key}`;
      if (a[key].length === b[key].length)
        a[key].forEach((x, i) => {
          const y = b[key][i]!;
          compare(x.value, y.value, `${path}.${i}`);
          if (movedPastCall(x, callsA, y, callsB))
            findings.push({
              path: `${path}.${i}.position`,
              kind: 'difference',
              reason: 'before a call in one record, after it in the other',
            });
        });
      else if (bothComplete(key))
        findings.push({ path: `${path}.count`, kind: 'difference', left: a[key].length, right: b[key].length });
      else unknown(`${path}.count`, 'coverage is incomplete');
    }
  };
  if (left.provenance.redacted || right.provenance.redacted) unknown('trace', 'evidence was redacted');
  if (!left.inputAvailable || !right.inputAvailable) unknown('input', 'input unavailable');
  else compare(left.input, right.input, 'input');
  const compareOperations = () => {
    const a = operations(left),
      b = operations(right);
    const paired = new Map<Operation, Operation>();
    const layers = Math.max(0, ...a.map((op) => op.layer), ...b.map((op) => op.layer));
    for (let layer = 0; layer <= layers && !first(); layer++) {
      const aa = a.filter((op) => op.layer === layer),
        bb = b.filter((op) => op.layer === layer);
      const keys = [...new Set([...aa.map((op) => op.key), ...bb.map((op) => op.key)])].sort();
      for (const key of keys) {
        const groupA = aa.filter((op) => op.key === key),
          groupB = bb.filter((op) => op.key === key);
        if (
          groupA.some((op) => op.parent && !paired.has(op.parent)) ||
          groupB.some((op) => op.parent && ![...paired.values()].includes(op.parent))
        ) {
          unknown(`operations.layer${layer}.${key}`, 'ambiguous parent');
          continue;
        }
        if (hasMask(key) || [...aa, ...bb].some((op) => hasMask(op.key))) {
          unknown(`operations.layer${layer}`, 'redacted operation name');
          continue;
        }
        // Parent matches constrain nested operations even if names recur elsewhere.
        const parents = [
          ...new Set([
            ...groupA.map((op) => op.parent),
            ...groupB.map((op) => (op.parent ? [...paired].find(([, p]) => p === op.parent)?.[0] : undefined)),
          ]),
        ];
        for (const parent of parents) {
          const x = groupA.filter((op) => op.parent === parent),
            y = groupB.filter((op) => (parent ? op.parent === paired.get(parent) : !op.parent));
          const path = `operations.layer${layer}.${key}`;
          if (parent && !paired.has(parent)) {
            unknown(path, 'ambiguous parent');
            continue;
          }
          const field = key === 'model' ? 'models' : 'tools';
          if (x.length !== y.length) {
            if (bothComplete(field))
              findings.push({
                path: `${path}.count`,
                kind: 'difference',
                left: x.length,
                right: y.length,
              });
            else unknown(`${path}.count`, 'operation coverage is incomplete');
          }
          if (
            x.length > 1 &&
            y.length > 1 &&
            (x.some((op) => a.some((child) => child.parent === op)) ||
              y.some((op) => b.some((child) => child.parent === op)))
          ) {
            unknown(path, 'ambiguous parent pairing');
            continue;
          }
          const remaining = [...y];
          const residual: Operation[] = [];
          for (const op of x) {
            const index = remaining.findIndex(
              (other) =>
                !hasMask(observable(op)) &&
                !hasMask(observable(other)) &&
                isDeepStrictEqual(observable(op), observable(other)),
            );
            if (index < 0) residual.push(op);
            else paired.set(op, remaining.splice(index, 1)[0]!);
          }
          if (residual.length === 1 && remaining.length === 1) paired.set(residual[0]!, remaining[0]!);
          else if (residual.length && remaining.length) unknown(path, 'ambiguous pairing');
          for (const op of x) {
            const other = paired.get(op);
            if (!other) continue;
            const l = observable(op),
              r = observable(other);
            compare(l.input, r.input, `${path}.input`);
            compare(l.status, r.status, `${path}.status`);
            if ('result' in l || 'result' in r) compare(l.result, r.result, `${path}.result`);
            if ('error' in l || 'error' in r) compare(l.error, r.error, `${path}.error`);
            if ('usage' in l || 'usage' in r) {
              if (l.usage && r.usage) {
                const fields = [...new Set([...Object.keys(l.usage), ...Object.keys(r.usage)])].sort();
                for (const field of fields) {
                  const lv = (l.usage as Record<string, unknown>)[field],
                    rv = (r.usage as Record<string, unknown>)[field];
                  if (lv === undefined || rv === undefined)
                    unknown(`${path}.usage.${field}`, 'usage field unavailable');
                  else compare(lv, rv, `${path}.usage.${field}`);
                }
              } else unknown(`${path}.usage`, 'usage unavailable');
            }
          }
        }
      }
    }
  };
  if (!first()) {
    checkCoverage('tools');
    checkCoverage('models');
    if ([...left.events, ...right.events].some((e) => e.type === 'model.responded')) checkCoverage('usage');
    for (const key of ['messages', 'memory'] as const)
      if (left.coverage[key] !== right.coverage[key] || observations(left)[key].length) checkCoverage(key);
    const shapes = [eventShapes(left), eventShapes(right)] as const;
    // Equal events need no pairing, which can be ambiguous for repeated calls.
    if (hasMask(shapes) || !isDeepStrictEqual(...shapes)) {
      compareOperations();
      if (!first()) compareObservations();
    }
  }
  if (!first()) {
    compare(left.status, right.status, 'status');
    if (left.outputAvailable && right.outputAvailable) compare(left.output, right.output, 'output');
    else if (
      left.outputAvailable !== right.outputAvailable ||
      left.status === 'completed' ||
      right.status === 'completed'
    )
      unknown('output', 'output unavailable');
    if (left.error || right.error) compare(left.error, right.error, 'error');
  }
  if (!first()) {
    // State is what the agent left behind, so it's compared like the output. Each entry is a path of its own.
    const a = comparableState(left, options?.ignoreState),
      b = comparableState(right, options?.ignoreState);
    if (a && b) compare(a, b, 'state');
    else if (a || b) unknown('state', 'state unavailable');
  }
  return {
    verdict: first() ? 'fail' : findings.some((f) => f.kind === 'unknown') ? 'inconclusive' : 'pass',
    findings,
  };
}
