import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { snapshot, validateExecution, type Execution } from './records.js';
export * from './evaluation.js';

import { redactExecution, type Redaction } from './redaction.js';
export { redact, type Redaction } from './redaction.js';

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
export async function storeExecution(record: Execution, dir = '.circuit', options?: Redaction) {
  if (!/^[a-zA-Z0-9_-]+$/.test(record.id) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(record.id))
    throw Error('Invalid execution ID for artifact storage.');
  const path = join(dir, record.id + '.json');
  await mkdir(dir, { recursive: true });
  await saveExecution(record, path, options);
  return path;
}
export async function loadExecutions(path: string): Promise<Execution[]> {
  const content = await readFile(path, 'utf8');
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

export * from './calibration.js';
