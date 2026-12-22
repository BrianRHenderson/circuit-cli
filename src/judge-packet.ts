// The evidence as a model judge sees it: what a verdict can rest on, with IDs a small model can copy.
// Record IDs are UUIDs, and a record has more of them than a judge may cite (its own, its trial's).
import type { AgentEvent, Execution } from './records.js';

export interface JudgePacket {
  evidence: Record<string, unknown>;
  /** The IDs the judge may cite: `e1` for the first event, `s1` for the first state entry. */
  ids: string[];
  /** The record's own ID for a short one, or undefined when the judge made it up. */
  resolve(id: string): string | undefined;
}

export function judgePacket(record: Execution): JudgePacket {
  const events = record.events.map((event, i) => [`e${i + 1}`, event.id] as const);
  const state = (record.state ?? []).map((entry, i) => [`s${i + 1}`, entry.id] as const);
  const recordIds = new Map<string, string>([...events, ...state]);
  const shortIds = new Map(events.map(([short, id]) => [id, short]));

  /** An event without its bookkeeping. `parentId` stays, since it links a tool's result to its request. */
  const shortEvent = (event: AgentEvent) => {
    const { id, parentId, runId: _run, sequence: _sequence, timestamp: _time, turnId: _turn, ...rest } = event;
    const { operationId: _operation, ...content } = rest as typeof rest & { operationId?: string };
    const parent = parentId === null ? undefined : shortIds.get(parentId);
    return { id: shortIds.get(id), ...(parent && { parentId: parent }), ...content };
  };
  const { mode, status, startedAt, finishedAt, input, output, error, coverage, metrics } = record;
  return {
    evidence: {
      mode,
      status,
      startedAt,
      finishedAt,
      input,
      output,
      error,
      coverage,
      metrics,
      events: record.events.map(shortEvent),
      ...(record.state && { state: record.state.map((entry, i) => ({ ...entry, id: state[i]![0] })) }),
    },
    ids: [...recordIds.keys()],
    resolve: (id) => recordIds.get(id),
  };
}
