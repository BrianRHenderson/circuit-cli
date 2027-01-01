// Finds where a Vitest matcher saw the first difference. Its message shortens both values, often to the parts
// that are the same, and its error doesn't say which matcher it was. So the matchers that compare parts are
// wrapped, with chai's own `overwriteMethod`, to note what they compared.
//
// The matcher itself decides here too: whether two parts differ is what it says about them alone. That keeps
// partial matches, asymmetric matchers and the project's equality testers right.
//
// It happens while the matcher fails, because a cleanup can change both values right after. Only a trial keeps
// the result, so a failure anywhere else costs nothing more.
import { inspect, isDeepStrictEqual } from 'node:util';
import { chai } from 'vitest';
import { assertionScope } from './assertion-scope.js';
import { describeExpected, isAsymmetric, type AsymmetricMatcher } from './asymmetric.js';
import { noteMismatch, trialScope, type Mismatch, type MismatchSide } from './mismatch.js';
import { snapshot } from './plain-json.js';
import { hasMask, redact, redactMatcher, type Redaction } from './redaction.js';

type Matcher = (this: object, ...args: unknown[]) => unknown;
type Path = Mismatch['path'];
type Compare = 'toEqual' | 'toStrictEqual' | 'toMatchObject';
/** Whether a matcher accepts one value, or a part of one. */
type Accepts = (actual: unknown, expected: unknown) => boolean;

const nothing = Symbol('nothing');
interface Difference {
  path: Path;
  /** `nothing` for a property or an entry that isn't there. */
  expected: unknown;
  actual: unknown;
}

/** After this many comparisons, the place found so far is the answer. */
const MAX_COMPARISONS = 20_000;
/** The longest text of a value, in characters. */
const MAX_TEXT = 400;

const has = (value: object, key: string) => Object.hasOwn(value, key);
/** Plain enough to look into. What a Map, a Date or an error holds isn't a property. */
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === 'object' &&
  Object.prototype.toString.call(value) === '[object Object]' &&
  !(Symbol.iterator in value) &&
  !isAsymmetric(value);

/** `target` with one other property, as an object of the class that `prototype` belongs to. */
function withProperty(target: object, prototype: object | null, key: string, value: unknown) {
  // Changed before the copy is made: a property of a frozen object stays fixed in a copy of it.
  const properties = Object.getOwnPropertyDescriptors(target);
  if (value === nothing) Reflect.deleteProperty(properties, key);
  else {
    const property = { value, enumerable: true, configurable: true, writable: true };
    // Defined and not assigned, for a property named `__proto__`.
    Object.defineProperty(properties, key, { value: property, enumerable: true, configurable: true });
  }
  return Object.create(prototype, properties) as object;
}

/** One of Vitest's matchers, as a question. */
const asking =
  (matcher: Matcher): Accepts =>
  (actual, expected) => {
    try {
      matcher.call(new chai.Assertion(actual), expected);
      return true;
    } catch {
      return false;
    }
  };

/** Looks for the first difference between two values that `accepts` refuses. `method` says what counts as one. */
function findDifference(method: Compare, accepts: Accepts, actual: unknown, expected: unknown): Difference {
  let left = MAX_COMPARISONS;
  function matches(a: unknown, e: unknown) {
    if (Object.is(a, e)) return true;
    left--;
    return accepts(a, e);
  }
  function look(a: unknown, e: unknown, path: Path): Difference {
    const inside =
      left <= 0
        ? undefined
        : Array.isArray(a) && Array.isArray(e)
          ? inArray(a, e, path)
          : isObject(a) && isObject(e)
            ? inObject(a, e, path)
            : undefined;
    return inside ?? { path, expected: e, actual: a };
  }
  function inArray(a: unknown[], e: unknown[], path: Path): Difference | undefined {
    // As for a property: a tester for whole arrays can allow an entry that differs.
    const isAllowed = (at: number) =>
      a.length === e.length &&
      matches(
        e.map((item, other) => (other === at ? a[at] : item) as unknown),
        e,
      );
    const isSame = (at: number) => matches(a[at], e[at]) || isAllowed(at);
    let index = 0;
    while (index < a.length && index < e.length && left > 0 && isSame(index)) index++;
    if (left <= 0) return undefined;
    // With a gap of that size here, the rest fits: these entries are too many, or missing.
    const extra = a.length - e.length;
    const rest = (extra > 0 ? e : a).slice(index);
    const fits = rest.every((item, offset) =>
      extra > 0 ? matches(a[index + extra + offset], item) : matches(item, e[index - extra + offset]),
    );
    const here = [...path, index];
    if (extra > 0 && fits) return { path: here, expected: nothing, actual: a[index] };
    if (extra < 0 && fits) return { path: here, expected: e[index], actual: nothing };
    return index < Math.min(a.length, e.length) ? look(a[index], e[index], here) : undefined;
  }
  function inObject(a: Record<string, unknown>, e: Record<string, unknown>, path: Path): Difference | undefined {
    const isPartial = method === 'toMatchObject';
    const ignoresUndefined = method === 'toEqual';
    const isThere = (key: string) => has(a, key) || (isPartial && key in a && !(key in Object.prototype));
    const prototype = Object.getPrototypeOf(a) as object | null;
    // In the order in which the test names them. What only the agent has comes after that.
    const keys = [...Object.keys(e), ...(isPartial ? [] : Object.keys(a).filter((key) => !has(e, key)))];
    for (const key of keys) {
      if (left <= 0) return undefined;
      const expected = has(e, key) ? e[key] : nothing;
      const actual = isThere(key) ? a[key] : nothing;
      if (expected !== nothing && actual !== nothing) {
        if (matches(actual, expected)) continue;
      } else if (ignoresUndefined && (expected === nothing ? actual : expected) === undefined) continue;
      // An equality tester can allow what the matcher alone refuses. Then this isn't why it failed.
      if (matches(withProperty(e, prototype, key, actual), e)) continue;
      const here = [...path, key];
      return expected === nothing || actual === nothing
        ? { path: here, expected, actual }
        : look(actual, expected, here);
    }
    return undefined;
  }
  return look(actual, expected, []);
}

/** `a.b[0]` as steps. A property that has the whole name comes first, as in Vitest. */
function propertyPath(value: unknown, name: unknown): Path {
  if (Array.isArray(name)) return name.map((step: string | number) => step);
  const text = String(name);
  if (value && typeof value === 'object' && has(value, text)) return [text];
  return text
    .split(/[.[\]]/)
    .filter(Boolean)
    .map((step) => (/^\d+$/.test(step) ? Number(step) : step));
}

/** What a failed matcher compared, and where that was. Undefined when it has no part to point at. */
function differenceOf(name: string, matchers: Record<Compare, Matcher>, actual: unknown, args: unknown[]) {
  const [first, second] = args;
  switch (name) {
    case 'toEqual':
    case 'toStrictEqual':
    case 'toMatchObject':
      return findDifference(name, asking(matchers[name]), actual, first);
    case 'toHaveProperty': {
      if (args.length < 2) return undefined;
      const start = propertyPath(actual, first);
      let value = actual;
      for (const step of start) {
        if (value == null || !(step in Object(value)))
          return { path: start, expected: second, actual: nothing } satisfies Difference;
        value = (value as Record<string | number, unknown>)[step];
      }
      const found = findDifference('toEqual', asking(matchers.toEqual), value, second);
      return { ...found, path: [...start, ...found.path] };
    }
    case 'toHaveLength':
      return { path: ['length'], expected: first, actual: (actual as { length: unknown }).length };
    case 'toBe': {
      // Two objects with the same content can fail. No part of them says why.
      const isPart = (value: unknown) => !!value && typeof value === 'object';
      return isPart(actual) && isPart(first) ? undefined : { path: [], expected: first, actual };
    }
  }
  return undefined;
}

/**
 * The value at the end of `path`, redacted as a part of the whole: a rule for a property needs its name.
 * Where a property above is masked, the path ends there, because the names below it are hidden too.
 */
function redactAt(path: Path, value: unknown, options?: Redaction): { path: Path; value: unknown } {
  const whole = path.reduceRight<unknown>(
    (inner, step) => (typeof step === 'number' ? [inner] : Object.fromEntries([[step, inner]])),
    value,
  );
  let rest = whole && typeof whole === 'object' ? redactMatcher(whole, options) : redact(whole, options);
  const safe: Path = [];
  for (const step of path) {
    if (!rest || typeof rest !== 'object') break;
    const [key, inner] = Object.entries(rest)[0]!;
    safe.push(typeof step === 'number' ? step : key);
    rest = inner;
  }
  return { path: safe, value: rest };
}
const tag = (value: object) => Object.prototype.toString.call(value);
/** A copy that redaction can walk through. What it can't see into, such as a Map, leaves its name only. */
function walkable(value: unknown, parents: readonly unknown[] = []): unknown {
  if (!value || typeof value !== 'object') return value;
  if (parents.includes(value)) return '[Circular]';
  const inside = [...parents, value];
  if (Array.isArray(value)) return Array.from(value, (item) => walkable(item, inside));
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walkable(item, inside)]));
  return isAsymmetric(value) || ['[object Date]', '[object RegExp]'].includes(tag(value)) ? value : tag(value);
}

const describe = (matcher: AsymmetricMatcher) => chai.util.inspect(matcher);
/** A redacted value as the report has it. */
function sideOf(value: unknown, options?: Redaction): MismatchSide {
  if (isAsymmetric(value)) return shorten(describe(value));
  const plain = describeExpected(value, describe);
  try {
    const json = JSON.stringify(snapshot(plain));
    return json.length <= MAX_TEXT ? { value: JSON.parse(json) as unknown } : shorten(json);
  } catch {
    // Such as undefined, NaN or a function. Redacted again, because some have a name that was no text before.
    const limits = { depth: 3, breakLength: Infinity, maxArrayLength: 20, maxStringLength: 100 };
    return shorten(String(redact(inspect(plain, limits), options)));
  }
}
const shorten = (text: string): MismatchSide =>
  text.length <= MAX_TEXT ? { text } : { text: text.slice(0, MAX_TEXT) + '…', cut: true };

/** Two long texts, from shortly before the place where they differ. */
function longTexts(expected: string, actual: string): [MismatchSide, MismatchSide] {
  let same = 0;
  while (same < expected.length && expected[same] === actual[same]) same++;
  const from = Math.max(0, same - 40);
  const part = (text: string): MismatchSide => {
    const end = from + MAX_TEXT / 2;
    if (!from && text.length <= end) return { value: text };
    const shown = (from ? '…' : '') + text.slice(from, end) + (text.length > end ? '…' : '');
    return { text: JSON.stringify(shown), cut: true };
  };
  return [part(expected), part(actual)];
}

/** Redacted before anything reads it: the report, the text for people, and the comparison of trials. */
function toMismatch(matcher: string, { path, expected, actual }: Difference, options?: Redaction) {
  const [e, a] = [expected, actual].map((value) =>
    value === nothing ? undefined : redactAt(path, walkable(value), options),
  );
  const side = (safe: typeof e): MismatchSide => (safe ? sideOf(safe.value, options) : { missing: true });
  const isLong = (value: unknown): value is string => typeof value === 'string' && value.length > MAX_TEXT;
  const both =
    typeof e?.value === 'string' && typeof a?.value === 'string' && (isLong(e.value) || isLong(a.value))
      ? longTexts(e.value, a.value)
      : [side(e), side(a)];
  // The same on both sides without a mask, such as for two maps, would only confuse.
  if (isDeepStrictEqual(both[0], both[1]) && !hasMask(both)) return undefined;
  return { matcher, path: (e ?? a)!.path, expected: both[0]!, actual: both[1]! } satisfies Mismatch;
}

const names = ['toEqual', 'toStrictEqual', 'toMatchObject', 'toHaveProperty', 'toHaveLength', 'toBe'] as const;
/**
 * On chai's prototype: how each copy of Circuit in this worker finds its running trial, with the redaction of
 * it. A worker can load Circuit again for the next test file, but wraps the matchers once.
 */
const trials = Symbol.for('circuit-cli.mismatch.trials');
type FindTrial = () => { redaction?: Redaction } | undefined;

/** Makes one matcher note what `find` says it compared, when it fails in a trial. Nothing else about it changes. */
function noteOn(
  prototype: object,
  name: string,
  findTrial: FindTrial,
  find: (actual: unknown, args: unknown[], error: unknown) => Difference | undefined,
) {
  chai.util.overwriteMethod(prototype, name, (original: Matcher) => {
    return function (this: object, ...args: unknown[]) {
      try {
        return original.apply(this, args);
      } catch (error) {
        const trial = findTrial();
        // A negated matcher fails because nothing differs.
        if (trial && !chai.util.flag(this, 'negate'))
          try {
            const difference = find(chai.util.flag(this, 'object'), args, error);
            const mismatch = difference && toMismatch(name, difference, trial.redaction);
            if (mismatch) noteMismatch(error, mismatch);
          } catch {
            // Whatever stops the search, the failure itself is what the test has to see.
          }
        throw error;
      }
    };
  });
}
const currentTrial: FindTrial = () => trialScope.getStore() && { redaction: assertionScope.getStore()?.redaction };

/** For Vitest's own matchers. */
export function noteMismatches() {
  const prototype = chai.Assertion.prototype as unknown as Record<string | symbol, unknown>;
  const others = prototype[trials] as FindTrial[] | undefined;
  if (others) return void others.push(currentTrial);
  const copies = [currentTrial];
  Object.defineProperty(prototype, trials, { value: copies });
  const matchers = Object.fromEntries(names.map((name) => [name, prototype[name]])) as Record<string, Matcher>;
  const findTrial = () => copies.map((find) => find()).find((found) => found);
  for (const name of names)
    noteOn(prototype, name, findTrial, (actual, args) => differenceOf(name, matchers, actual, args));
}

/** What a partial match of Circuit's own compared, and its rule for a part of it. */
export interface PartialMatch {
  /** Where `actual` is, such as the name of a state. */
  path: Path;
  actual: unknown;
  expected: unknown;
  accepts: Accepts;
}
/**
 * For a matcher that `expect.extend` has just added. Each copy of Circuit adds its own, so this doesn't look for
 * another copy. `compared` gives nothing when the failure wasn't about the two values.
 */
export function notePartialMatch(
  name: string,
  compared: (subject: unknown, args: unknown[]) => PartialMatch | undefined,
) {
  noteOn(chai.Assertion.prototype, name, currentTrial, (subject, args, error) => {
    // Any other error is about the check, such as evidence that it can't read.
    if ((error as Error).constructor.name !== 'JestExtendError') return undefined;
    const match = compared(subject, args);
    // A matcher inside the expected value can answer differently the second time.
    if (!match || match.accepts(match.actual, match.expected)) return undefined;
    const found = findDifference('toMatchObject', match.accepts, match.actual, match.expected);
    return { ...found, path: [...match.path, ...found.path] };
  });
}
