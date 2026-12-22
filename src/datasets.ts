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

/** Selection is ranked using SHA-256 over this versioned tuple and the row ID. */
export const DATASET_SELECTION_ALGORITHM = 'circuit-dataset-selection-v1' as const;
export interface DatasetSelectionOptions {
  ids?: readonly string[];
  tags?: readonly string[];
  sample?: number;
  seed?: string;
}
export interface DatasetSelectionManifest {
  algorithm: typeof DATASET_SELECTION_ALGORITHM;
  filters: { ids: string[] | null; tags: string[] | null };
  sample: number | null;
  seed: string | null;
  cases: { id: string; fingerprint: string }[];
}
export interface DatasetSelection<T> {
  rows: DatasetCase<T>[];
  manifest: DatasetSelectionManifest;
}

/** Validate the entire dataset before applying filters or deterministic sampling. */
export function selectDataset<T>(
  rows: readonly DatasetCase<T>[],
  options: DatasetSelectionOptions = {},
): DatasetSelection<T> {
  if (!Array.isArray(rows) || !rows.length) throw Error('Dataset must be a nonempty array.');
  const values = rows.map((row) => {
    if (!row || typeof row !== 'object' || !Object.hasOwn(row, 'value')) throw Error('Invalid dataset case.');
    return row.value;
  });
  const validated = dataset(values);
  for (let i = 0; i < validated.length; i++) {
    const row = rows[i]!,
      expected = validated[i]!;
    if (row.id !== expected.id || row.fingerprint !== expected.fingerprint)
      throw Error('Invalid dataset case identity or fingerprint at row ' + (i + 1));
    const value = expected.value;
    if (value && typeof value === 'object' && Object.hasOwn(value, 'tags')) {
      const tags = (value as { tags: unknown }).tags;
      if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string'))
        throw Error('Tags must be a string array at row ' + (i + 1));
    }
  }
  const filter = (name: string, value: readonly string[] | undefined) => {
    if (value === undefined) return null;
    if (
      !Array.isArray(value) ||
      !value.length ||
      !value.every((item) => typeof item === 'string' && item.trim())
    )
      throw Error(name + ' must be a nonempty array of nonempty strings.');
    return [...new Set(value)].sort();
  };
  const ids = filter('IDs', options.ids),
    tags = filter('Tags', options.tags);
  if (ids) {
    const known = new Set(validated.map((row) => row.id));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length) throw Error('Unknown dataset IDs: ' + unknown.join(', '));
  }
  if (options.sample !== undefined && (!Number.isSafeInteger(options.sample) || options.sample <= 0))
    throw Error('Sample must be a positive integer.');
  if (options.sample !== undefined && (typeof options.seed !== 'string' || !options.seed.length))
    throw Error('Sampling requires a nonempty string seed.');
  if (options.seed !== undefined && (typeof options.seed !== 'string' || !options.seed.length))
    throw Error('Seed must be a nonempty string.');
  const idSet = ids && new Set(ids),
    tagSet = tags && new Set(tags);
  let selected = validated.filter((row) => {
    if (idSet && !idSet.has(row.id)) return false;
    if (!tagSet) return true;
    const value = row.value;
    const rowTags =
      value && typeof value === 'object' && Object.hasOwn(value, 'tags')
        ? (value as { tags: string[] }).tags
        : [];
    return rowTags.some((tag) => tagSet.has(tag));
  });
  if (!selected.length) throw Error('Dataset selection matched no rows.');
  if (options.sample !== undefined) {
    if (options.sample > selected.length) throw Error('Sample exceeds matching dataset rows.');
    const seed = options.seed!;
    selected = selected
      .map((row) => ({
        row,
        rank: fingerprint([DATASET_SELECTION_ALGORITHM, seed, row.id]),
      }))
      .sort((a, b) =>
        a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0,
      )
      .slice(0, options.sample)
      .map(({ row }) => row);
  }
  return snapshot({
    rows: selected,
    manifest: {
      algorithm: DATASET_SELECTION_ALGORITHM,
      filters: { ids, tags },
      sample: options.sample ?? null,
      seed: options.seed ?? null,
      cases: selected.map(({ id, fingerprint }) => ({ id, fingerprint })),
    },
  });
}
