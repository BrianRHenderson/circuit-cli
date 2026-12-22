/** Vitest's `expect.any(String)`, `expect.stringContaining('x')` and the like. */
export interface AsymmetricMatcher {
  asymmetricMatch(actual: unknown): boolean;
}
export function isAsymmetric(value: unknown): value is AsymmetricMatcher {
  return (
    !!value && typeof value === 'object' && 'asymmetricMatch' in value && typeof value.asymmetricMatch === 'function'
  );
}

/**
 * `value` with each asymmetric matcher replaced by its text, such as `Any<String>`, so that a
 * finding can hold it. Anything else is returned as it is, for the evidence check to judge.
 */
export function describeExpected(
  value: unknown,
  describe: (matcher: AsymmetricMatcher) => string,
  parents: readonly unknown[] = [],
): unknown {
  if (isAsymmetric(value)) return describe(value);
  if (!value || typeof value !== 'object' || parents.includes(value)) return value;
  const inside = [...parents, value];
  const entries = Object.entries(value).map(([key, v]) => [key, describeExpected(v, describe, inside)] as const);
  if (entries.every(([key, v]) => v === (value as Record<string, unknown>)[key])) return value;
  return Array.isArray(value) ? entries.map(([, v]) => v) : Object.fromEntries(entries);
}
