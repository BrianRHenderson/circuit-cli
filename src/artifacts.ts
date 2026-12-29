// Execution records as files: redact, save, load and replay them.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateExecution, type Execution } from './records.js';
import { redactExecution, type Redaction } from './redaction.js';

/** Folders below the evidence `directory`: one file per record, the files that tests attached, and baselines. */
export const runsFolder = 'runs';
export const attachmentsFolder = 'attachments';
export const baselinesFolder = 'baselines';

export function safeEvidence(record: Execution, options?: Redaction): Execution {
  const original = validateExecution(record);
  const safe = redactExecution(original, options) as Execution;
  return validateExecution({
    ...safe,
    provenance: {
      ...safe.provenance,
      redacted: original.provenance.redacted || !isDeepStrictEqual(original, safe),
    },
  });
}
export async function saveExecution(execution: Execution, path: string, redaction?: Redaction) {
  const safe = safeEvidence(execution, redaction);
  await writeFile(path, JSON.stringify(safe, null, path.endsWith('.jsonl') ? 0 : 2) + '\n', {
    encoding: 'utf8',
    flag: 'wx',
  });
}
export async function storeExecution(record: Execution, dir = join('.circuit', runsFolder), options?: Redaction) {
  if (!/^[a-zA-Z0-9_-]+$/.test(record.id) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(record.id))
    throw Error('Invalid execution ID for artifact storage.');
  const path = join(dir, record.id + '.json');
  await mkdir(dir, { recursive: true });
  await saveExecution(record, path, options);
  return path;
}
export async function loadExecutions(path: string): Promise<Execution[]> {
  return parseExecutions(path, await readFile(path, 'utf8'));
}
export function parseExecutions(path: string, content: string): Execution[] {
  const records = path.endsWith('.jsonl') ? content.split(/\r?\n/).filter((s) => s.trim()) : [content];
  if (!records.length) throw Error('Empty execution artifact.');
  const ids = new Set<string>();
  return records.map((line, i) => {
    try {
      const record = validateExecution(JSON.parse(line));
      if (ids.has(record.id)) throw Error('Duplicate execution ID');
      ids.add(record.id);
      return record;
    } catch (error) {
      throw Error(path + ' record ' + (i + 1) + ': ' + (error as Error).message);
    }
  });
}
/** A directory replay row; line is null when the file or directory could not be read. */
export type ExecutionRow =
  { source: string; line: number; record: Execution } | { source: string; line: number | null; error: string };

/** Discover artifacts without following links and retain errors independently of other records. */
export async function* iterateExecutions(directory: string): AsyncGenerator<ExecutionRow> {
  const files: string[] = [];
  const errors: Extract<ExecutionRow, { error: string }>[] = [];
  async function discover(relative: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(join(directory, relative), {
        withFileTypes: true,
      });
    } catch {
      errors.push({
        source: relative || '.',
        line: null,
        error: 'Unable to read directory.',
      });
      return;
    }
    // Beside `runs`, these are Circuit's own folders and hold no records.
    const ownFolders = entries.some((entry) => entry.isDirectory() && entry.name === runsFolder)
      ? [attachmentsFolder, baselinesFolder]
      : [];
    for (const entry of entries) {
      const source = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!ownFolders.includes(entry.name)) await discover(source);
      } else if (entry.isFile() && /\.(?:json|jsonl)$/.test(entry.name)) files.push(source);
    }
  }
  await discover('');
  const sources = [
    ...files.map((source) => ({ source, kind: 'file' as const })),
    ...errors.map((row) => ({
      source: row.source,
      kind: 'error' as const,
      row,
    })),
  ].sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  if (!sources.length) throw Error('No execution artifacts discovered.');
  for (const entry of sources) {
    if (entry.kind === 'error') {
      yield entry.row;
      continue;
    }
    let content: string;
    try {
      content = await readFile(join(directory, entry.source), 'utf8');
    } catch {
      yield {
        source: entry.source,
        line: null,
        error: 'Unable to read artifact.',
      };
      continue;
    }
    const jsonl = entry.source.endsWith('.jsonl');
    const lines = jsonl ? content.split(/\r?\n/) : [content];
    let found = false;
    for (const [index, line] of lines.entries()) {
      if (jsonl && !line.trim()) continue;
      found = true;
      try {
        yield {
          source: entry.source,
          line: jsonl ? index + 1 : 1,
          record: validateExecution(JSON.parse(line)),
        };
      } catch {
        // Parsing and schema diagnostics can include arbitrary artifact content.
        yield {
          source: entry.source,
          line: jsonl ? index + 1 : 1,
          error: 'Invalid execution artifact.',
        };
      }
    }
    if (!found)
      yield {
        source: entry.source,
        line: 1,
        error: 'Empty execution artifact.',
      };
  }
}

export async function loadExecution(path: string): Promise<Execution> {
  const records = await loadExecutions(path);
  if (records.length !== 1) throw Error('Expected one execution. Use loadExecutions for multiple records.');
  return records[0]!;
}
export function replayExecution(record: Execution): Execution {
  const original = validateExecution(record);
  return validateExecution({
    ...original,
    mode: 'replay',
    provenance: { ...original.provenance, replayOf: original.id },
  });
}
export async function replay<T>(record: Execution, check: (record: Execution) => T | Promise<T>) {
  return check(replayExecution(record));
}
