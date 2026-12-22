import { randomUUID } from 'node:crypto';
import { EvidenceError, eventSchema, serializeError, snapshot, type AgentEvent, type Observation } from '../records.js';
import type { Faults } from './faults.js';

/** Records an execution's events, and ends the calls that are still open when it fails. */
export class EventRecorder {
  readonly events: AgentEvent[] = [];
  turnId: string | null = null;
  /** The parent of an event that names none: the event that started the agent. */
  root: string | null = null;
  private readonly ids = new Set<string>();
  private readonly open = new Map<string, (error: unknown) => void>();
  private closed = false;

  constructor(
    private readonly runId: string,
    private readonly startedAt: string,
    private readonly faults: Faults,
  ) {}

  /** The current time, but never before the last event, because a clock can go back. */
  now() {
    return new Date(Math.max(Date.now(), Date.parse(this.events.at(-1)?.timestamp ?? this.startedAt))).toISOString();
  }

  /** Records one event and returns its ID. An event that can't be recorded is a fault. */
  record(event: Observation, parentId: string | null = this.root): string {
    if (this.closed) throw Error('Execution has ended.');
    const id = randomUUID();
    try {
      if (parentId && !this.ids.has(parentId)) throw Error('Unknown event parent');
      const captured = snapshot({
        ...event,
        id,
        runId: this.runId,
        sequence: this.events.length + 1,
        timestamp: this.now(),
        turnId: this.turnId,
        parentId,
      });
      eventSchema.parse(captured);
      this.events.push(captured);
      this.ids.add(id);
      return id;
    } catch (error) {
      const failure = error instanceof EvidenceError ? error : Error(serializeError(error).message);
      this.faults.add(failure, failure instanceof EvidenceError ? 'evidence' : undefined);
      throw failure;
    }
  }

  /** Notes that a call is under way. `end` records its last event if the execution fails first. */
  begin(operationId: string, end: (error: unknown) => void) {
    this.open.set(operationId, end);
  }
  finish(operationId: string) {
    this.open.delete(operationId);
  }
  get unfinished() {
    return this.open.size > 0;
  }
  endUnfinished(error: unknown) {
    for (const end of this.open.values()) end(error);
    this.open.clear();
  }

  /** Refuses every later event. */
  close() {
    this.closed = true;
  }
  get ended() {
    return this.closed;
  }
}
