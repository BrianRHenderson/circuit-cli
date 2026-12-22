// Seeds for `circuit generate`: real outputs the generator rewrites into good and bad variants.
// They come from saved recordings or from a case file, and pass through the project's redaction
// policy before any model sees them.
import { readFileSync, statSync } from 'node:fs';
import { iterateExecutions, loadExecutions, safeEvidence } from './artifacts.js';
import { caseRecord, readJudgeCases, type JudgeCaseToolCall } from './judge-cases.js';
import { redactRecord, type Redaction } from './redaction.js';
import { fingerprint, type Execution } from './records.js';

export interface Seed {
  /** What the agent was asked to do, when the seed case says. Generated cases keep it. */
  task?: string;
  input: unknown;
  output: unknown;
  toolCalls?: JudgeCaseToolCall[];
  /** Where the seed came from, for messages. */
  source: string;
}

/** The tool calls in a record, each with its result or error. */
function toolCallsOf(record: Execution): JudgeCaseToolCall[] {
  const calls: JudgeCaseToolCall[] = [];
  for (const event of record.events) {
    if (event.type !== 'tool.requested') continue;
    const end = record.events.find(
      (other) =>
        'operationId' in other &&
        other.operationId === event.operationId &&
        ['tool.succeeded', 'tool.failed', 'tool.cancelled', 'tool.blocked'].includes(other.type),
    );
    const input =
      event.input && typeof event.input === 'object' && !Array.isArray(event.input)
        ? (event.input as Record<string, unknown>)
        : { value: event.input };
    if (end?.type === 'tool.succeeded') calls.push({ name: event.name, input, result: end.result });
    else if (end && 'error' in end) calls.push({ name: event.name, input, error: end.error.message || end.type });
  }
  return calls;
}

function fromRecord(record: Execution, source: string, redaction?: Redaction): Seed | undefined {
  if (record.status !== 'completed' || !record.outputAvailable) return undefined;
  const safe = safeEvidence(record, redaction);
  const toolCalls = toolCallsOf(safe);
  return { input: safe.input, output: safe.output, ...(toolCalls.length ? { toolCalls } : {}), source };
}

function isExecutionFile(path: string) {
  if (path.endsWith('.json')) return true;
  const first = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .find((line) => line.trim());
  if (!first) throw Error(`${path} is empty.`);
  try {
    return (JSON.parse(first) as { schemaVersion?: unknown })?.schemaVersion !== undefined;
  } catch {
    throw Error(`${path} line 1 is not JSON.`);
  }
}

/**
 * Reads seeds from a directory of recordings, a recording file, or a case file's reviewed cases.
 * Failed runs and runs without an output are left out. Identical seeds are kept once.
 */
export async function loadSeeds(path: string, redaction?: Redaction): Promise<Seed[]> {
  const seeds: Seed[] = [];
  if (statSync(path).isDirectory()) {
    for await (const row of iterateExecutions(path)) {
      if ('error' in row) throw Error(`${row.source}${row.line ? ' line ' + row.line : ''}: ${row.error}`);
      const seed = fromRecord(row.record, row.source, redaction);
      if (seed) seeds.push(seed);
    }
  } else if (isExecutionFile(path)) {
    for (const record of await loadExecutions(path)) {
      const seed = fromRecord(record, path, redaction);
      if (seed) seeds.push(seed);
    }
  } else {
    // Only reviewed cases: unreviewed ones are guesses, and variants of guesses drift.
    for (const item of readJudgeCases(path).filter((item) => item.reviewed)) {
      const source = `${path} case ${item.id}`;
      const task = item.task === undefined ? {} : { task: String(redactRecord(item.task, redaction)) };
      if (item.record !== undefined) {
        const seed = fromRecord(await caseRecord(item, path), source, redaction);
        if (seed) seeds.push({ ...task, ...seed });
        continue;
      }
      const redacted = redactRecord(
        { input: item.input, output: item.output, ...(item.toolCalls ? { toolCalls: item.toolCalls } : {}) },
        redaction,
      ) as Omit<Seed, 'source' | 'task'>;
      seeds.push({ ...task, ...redacted, source });
    }
  }
  const seen = new Set<string>();
  return seeds.filter((seed) => {
    const hash = fingerprint({
      task: seed.task ?? null,
      input: seed.input,
      output: seed.output,
      toolCalls: seed.toolCalls ?? null,
    });
    if (seen.has(hash)) return false;
    seen.add(hash);
    return true;
  });
}
