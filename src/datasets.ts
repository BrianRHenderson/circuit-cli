import { readFile } from 'node:fs/promises';
import { Ajv } from 'ajv';
import { fingerprint, snapshot } from './records.js';
export interface DatasetCase<T> {
  id: string;
  fingerprint: string;
  value: T;
}
export function dataset<T>(values: readonly T[], schema?: object | boolean): DatasetCase<T>[] {
  if (!Array.isArray(values) || !values.length) throw Error('Dataset must be a nonempty array.');
  const ids = new Set<string>(),
    ajv = new Ajv({ allErrors: true }),
    validate = schema === undefined ? undefined : ajv.compile(schema);
  return values.map((value, index) => {
    const item = snapshot(value),
      hash = fingerprint(item);
    const id = item && typeof item === 'object' && Object.hasOwn(item, 'id') ? item.id : hash;
    if (typeof id !== 'string' || !id.trim() || ids.has(id))
      throw Error('Invalid or duplicate case ID at row ' + (index + 1) + ': ' + id);
    ids.add(id);
    if (validate && !validate(item))
      throw Error('Case ' + id + ' (row ' + (index + 1) + '): ' + ajv.errorsText(validate.errors));
    return snapshot({ id, fingerprint: hash, value: item });
  });
}
export async function loadDataset<T = unknown>(path: string, schema?: object | boolean) {
  try {
    const text = await readFile(path, 'utf8');
    const rows = path.endsWith('.jsonl')
      ? text.split(/\r?\n/).flatMap((line, i) => {
          if (!line.trim()) return [];
          try {
            return [JSON.parse(line)];
          } catch {
            throw Error('Invalid JSON on line ' + (i + 1));
          }
        })
      : JSON.parse(text);
    return dataset<T>(rows, schema);
  } catch (error) {
    throw Error(path + ': ' + (error as Error).message);
  }
}
