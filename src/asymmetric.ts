/** Vitest's `expect.any(String)`, `expect.stringContaining('x')` and the like. */
export interface AsymmetricMatcher {
  asymmetricMatch(actual: unknown): boolean;
}
export function isAsymmetric(value: unknown): value is AsymmetricMatcher {
  return (
    !!value && typeof value === 'object' && 'asymmetricMatch' in value && typeof value.asymmetricMatch === 'function'
  );
}

const isSchema = (sample: unknown) => !!sample && typeof sample === 'object' && '~standard' in sample;
// Tags, not `instanceof`: a test's values can come from another realm.
const tag = (value: object) => Object.prototype.toString.call(value);

/** A copy, because the test's matcher is used again, for example in the next trial. */
const copyWith = (matcher: AsymmetricMatcher, changes: object) =>
  Object.assign(Object.create(Object.getPrototypeOf(matcher) as object), matcher, changes) as AsymmetricMatcher;

function withSample(matcher: AsymmetricMatcher, rewrite: (sample: unknown) => unknown) {
  const { sample } = matcher as { sample?: unknown };
  if (sample === undefined) return matcher; // expect.anything()
  return copyWith(matcher, {
    // A schema matcher prints its last result, which can hold the input.
    ...('result' in matcher ? { result: undefined } : {}),
    // A schema is code that a walk would break.
    ...(isSchema(sample) ? {} : { sample: rewrite(sample) }),
  });
}

/** A pattern stays a pattern unless `rewrite` changes its text. */
function rewritePattern(pattern: object, rewrite: (text: unknown) => unknown) {
  const text = String(pattern),
    changed = rewrite(text);
  return changed === text ? pattern : changed;
}

/**
 * For a walk that rewrites what matchers hold: handles the values that a walk of plain data would
 * break. Returns nothing for plain data, which the caller walks itself.
 */
export function rewriteSpecial(value: object, rewrite: (inner: unknown) => unknown): { value: unknown } | undefined {
  if (isAsymmetric(value)) return { value: withSample(value, rewrite) };
  if (tag(value) === '[object RegExp]') return { value: rewritePattern(value, rewrite) };
  if (tag(value) === '[object Date]') return { value };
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
