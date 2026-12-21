// What of a record's state takes part in comparisons: trace diffs and baselines. Volatile fields,
// such as timestamps and generated IDs, change on every run, so `ignore` paths leave them out.
import { fingerprint, type Execution } from './records.js';

/**
 * Dot paths into state, starting with the entry's name: `order.updatedAt`, `order.items.*.id`.
 * `*` matches any one key or array index. Paths split on `.` with no escape, so an entry name or key that
 * contains a dot can't be targeted; give volatile entries dot-free names. A bare name, such as `session`, leaves out the whole entry.
 */
export type StateIgnore = readonly string[];

/** A record's state as a name-to-value object, without ignored paths. Undefined when it has none. */
export function comparableState(record: Execution, ignore: StateIgnore = []): Record<string, unknown> | undefined {
  if (!record.state) return undefined;
  const patterns = ignore.map((path) => path.split('.'));
  // Null-prototype objects, so an entry or key named `__proto__` is stored as data, not a prototype change.
  const values: Record<string, unknown> = Object.create(null);
  for (const entry of record.state) {
    const value = without(entry.value, [entry.name], patterns);
    if (value !== OMITTED) values[entry.name] = value;
  }
  return values;
}

/** A fingerprint of the comparable state, or null when the record has none. */
export function stateFingerprint(record: Execution, ignore?: StateIgnore): string | null {
  const state = comparableState(record, ignore);
  return state ? fingerprint(state) : null;
}

const OMITTED = Symbol('omitted');

function matches(pattern: readonly string[], path: readonly string[]) {
  return pattern.length === path.length && pattern.every((part, i) => part === '*' || part === path[i]);
}

function without(value: unknown, path: string[], patterns: readonly (readonly string[])[]): unknown {
  if (patterns.some((pattern) => matches(pattern, path))) return OMITTED;
  // Only patterns longer than the path can reach inside the value.
  const deeper = patterns.filter((p) => p.length > path.length && matches(p.slice(0, path.length), path));
  if (!deeper.length || !value || typeof value !== 'object') return value;
  if (Array.isArray(value))
    // An ignored array item stays as null, so the items after it keep their positions.
    return value.map((item, i) => {
      const kept = without(item, [...path, String(i)], deeper);
      return kept === OMITTED ? null : kept;
    });
  const kept: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    const next = without(item, [...path, key], deeper);
    if (next !== OMITTED) kept[key] = next;
  }
  return kept;
}
