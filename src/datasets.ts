import { readFile } from 'node:fs/promises';
import { jsonSchemas } from './json-schema.js';
import { fingerprint, snapshot } from './records.js';
export interface DatasetCase<T> {
  id: string;
  fingerprint: string;
  value: T;
}
export function dataset<T>(values: readonly T[], schema?: object | boolean): DatasetCase<T>[] {
  if (!Array.isArray(values) || !values.length) throw Error('Dataset must be a nonempty array.');
  const ids = new Set<string>(),
    ajv = schema === undefined ? undefined : jsonSchemas(),
    validate = schema === undefined ? undefined : ajv!.compile(schema);
  return values.map((value, index) => {
    const item = snapshot(value),
      hash = fingerprint(item);
    const id = item && typeof item === 'object' && Object.hasOwn(item, 'id') ? item.id : hash;
    if (typeof id !== 'string' || !id.trim() || ids.has(id))
      throw Error('Invalid or duplicate case ID at row ' + (index + 1) + ': ' + id);
    ids.add(id);
    if (validate && !validate(item))
      throw Error('Case ' + id + ' (row ' + (index + 1) + '): ' + ajv!.errorsText(validate.errors));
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

export interface DatasetSelectionOptions {
  ids?: readonly string[];
  tags?: readonly string[];
  sample?: number;
  seed?: string;
}

/** A row's `tags`, checked. A row without any has none. */
function tagsOf(row: DatasetCase<unknown>): string[] {
  const { value } = row;
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'tags')) return [];
  const { tags } = value as { tags: unknown };
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string'))
    throw Error('Case ' + row.id + ': tags must be an array of strings.');
  return tags;
}
function filterSet(name: string, value: readonly string[] | undefined) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || !value.every((item) => typeof item === 'string' && item.trim()))
    throw Error(name + ' must be a nonempty array of nonempty strings.');
  return new Set<string>(value);
}

/**
 * Picks cases by ID, by tag, or as a seeded sample. A sample ranks case IDs by a hash of the seed
 * and the ID, so neither the order of the rows nor an edit to a row changes the pick.
 */
export function selectDataset<T>(
  rows: readonly DatasetCase<T>[],
  { ids, tags, sample, seed }: DatasetSelectionOptions = {},
): DatasetCase<T>[] {
  if (!Array.isArray(rows) || !rows.length) throw Error('Dataset must be a nonempty array.');
  if (!rows.every((row) => row && typeof row === 'object' && typeof row.id === 'string' && Object.hasOwn(row, 'value')))
    throw Error('selectDataset takes the cases that dataset or loadDataset returns.');
  const known = new Set<string>();
  for (const { id } of rows) {
    // Two datasets joined together can repeat an ID, and a sample could then hold one case twice.
    if (known.has(id)) throw Error('Duplicate case ID: ' + id);
    known.add(id);
  }
  const idSet = filterSet('IDs', ids),
    tagSet = filterSet('Tags', tags);
  if (idSet) {
    const unknown = [...idSet].filter((id) => !known.has(id));
    if (unknown.length) throw Error('Unknown dataset IDs: ' + unknown.join(', '));
  }
  if (seed !== undefined && (typeof seed !== 'string' || !seed)) throw Error('Seed must be a nonempty string.');
  // Every row's tags are checked, also when another filter leaves the row out.
  const tagged = rows.map((row) => ({ row, tags: tagsOf(row) }));
  const selected = tagged
    .filter((item) => (!idSet || idSet.has(item.row.id)) && (!tagSet || item.tags.some((tag) => tagSet.has(tag))))
    .map((item) => item.row);
  if (!selected.length) throw Error('Dataset selection matched no rows.');
  if (sample === undefined) return selected;
  if (!Number.isSafeInteger(sample) || sample <= 0) throw Error('Sample must be a positive integer.');
  if (seed === undefined) throw Error('Sampling requires a nonempty string seed.');
  if (sample > selected.length) throw Error('Sample exceeds matching dataset rows.');
  // Changing what is hashed here would change what every existing seed picks.
  const rank = (row: DatasetCase<T>) => fingerprint(['circuit-dataset-selection-v1', seed, row.id]);
  return selected
    .map((row) => ({ row, rank: rank(row) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .slice(0, sample)
    .map(({ row }) => row);
}
