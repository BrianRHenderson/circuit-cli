import { types } from 'node:util';

export class EvidenceError extends Error {
  readonly diagnostic;

  constructor(path: string, reason: string) {
    const hint =
      reason === 'negative zero'
        ? 'Use 0 instead of -0.'
        : reason === 'undefined'
          ? 'Omit undefined optional properties or use null, including for array items.'
          : 'Use plain JSON data with finite numbers and no circular references.';
    super('Unsupported evidence at ' + path + ': ' + reason + '. ' + hint);
    this.name = 'EvidenceError';
    this.diagnostic = { code: 'EVIDENCE_SERIALIZATION', path, reason, hint } as const;
  }
}

// `$.name` for identifier-like keys, otherwise `$["a.b"]`, so distinct keys never share a path.
const plainKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/**
 * Copies plain JSON, or throws `EvidenceError` with the path of the first value that isn't. `seal`
 * finishes each new object and array. The copy is built here, not by `structuredClone`, so that it
 * belongs to this code's realm and passes this check again under Vitest's VM pools.
 */
function copyPlainJson(value: unknown, seal: (built: object) => object): unknown {
  const active = new WeakSet<object>();
  function copy(v: unknown, path: string): unknown {
    const invalid = (reason: string): never => {
      throw new EvidenceError(path, reason);
    };
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return invalid('non-finite number');
      return Object.is(v, -0) ? invalid('negative zero') : v;
    }
    if (!v || typeof v !== 'object') return invalid(typeof v);
    if (types.isProxy(v)) return invalid('proxy');
    if (active.has(v)) return invalid('circular reference');
    const array = Array.isArray(v),
      proto = Object.getPrototypeOf(v);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
      return invalid('expected plain object or array');
    active.add(v);
    const keys = Reflect.ownKeys(v);
    if (array && keys.length !== v.length + 1) return invalid('sparse or extended array');
    const entries: [string, unknown][] = [];
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || (array && key !== String(entries.length)))
        return invalid('symbol or non-index array key');
      const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
      if (!descriptor.enumerable || !('value' in descriptor)) return invalid('hidden property or accessor ' + key);
      const child = array || plainKey.test(key) ? path + '.' + key : path + '[' + JSON.stringify(key) + ']';
      entries.push([key, copy(descriptor.value, child)]);
    }
    active.delete(v);
    return seal(array ? entries.map((e) => e[1]) : Object.fromEntries(entries));
  }
  return copy(value, '$');
}

/** A validated copy of plain JSON that nobody can change: what records hold. */
export function snapshot<T>(value: T): T {
  return copyPlainJson(value, Object.freeze) as T;
}

/** A validated copy of plain JSON that its receiver may change. */
export function mutableCopy<T>(value: T): T {
  return copyPlainJson(value, (built) => built) as T;
}
