import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { snapshot, validateExecution, type Execution } from './records.js';
export * from './evaluation.js';

export interface Redaction {
  keys?: string[];
  secrets?: string[];
}
const sensitive =
  /^(?:authorization|proxyAuthorization|password|passwd|secret|apiKey|clientSecret|token|accessToken|idToken|refreshToken|credential[s]?|cookie|setCookie|privateKey|sessionId|xApiKey)$/i;
export function redact(value: unknown, options: Redaction = {}): unknown {
  const keys = new Set(options.keys?.map((k) => k.toLowerCase()));
  const active = new WeakSet<object>();
  function visit(v: unknown): unknown {
    if (typeof v === 'string') {
      let text = v
        .replace(/\b(Bearer\s+|Basic\s+)[\w.~+\/-]+=*/gi, '$1[REDACTED]')
        .replace(/\b(sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED]')
        .replace(
          /\b((?:password|secret|api[_-]?key|access[_-]?token|token|cookie)\s*[:=]\s*)[^\s,;]+/gi,
          '$1[REDACTED]',
        );
      for (const secret of options.secrets ?? []) if (secret) text = text.replaceAll(secret, '[REDACTED]');
      return text;
    }
    if (!v || typeof v !== 'object') return v;
    if (active.has(v)) throw Error('Cannot redact circular evidence.');
    active.add(v);
    const result = Array.isArray(v)
      ? v.map(visit)
      : Object.fromEntries(
          Object.entries(v).map(([key, child]) => [
            key,
            keys.has(key.toLowerCase()) || sensitive.test(key.replace(/[-_]/g, ''))
              ? '[REDACTED]'
              : visit(child),
          ]),
        );
    active.delete(v);
    return result;
  }
  return visit(value);
}
export function safeEvidence(record: Execution, options?: Redaction): Execution {
  const original = validateExecution(record);
  const safe = redact(original, options) as Execution;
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
