// The first difference that made an assertion fail, as reports keep and show it. The saved report reader
// uses this too, so nothing here may load Vitest. assertion-mismatch.ts finds the difference.

/**
 * One side of a difference: the value as JSON, or its text where JSON has no such value or it's too long.
 * `missing` is a property or an entry that isn't there, which is not the same as `undefined` or `null`.
 */
export type MismatchSide = { value: unknown } | { text: string; cut?: true } | { missing: true };
export interface Mismatch {
  /** The matcher that failed, such as `toMatchObject`. */
  matcher: string;
  /** The way from the checked value to the difference: names and positions. Empty for the value itself. */
  path: (string | number)[];
  expected: MismatchSide;
  actual: MismatchSide;
}

// On the error, because only that gets from the matcher to the trial. A registered symbol, so two copies of
// Circuit in one worker agree on it. Not enumerable, so Vitest doesn't print or send it.
const source = Symbol.for('circuit-cli.mismatch');
type Find = () => Mismatch | undefined;
const findOf = (error: unknown) => (error instanceof Error ? (error as { [source]?: Find })[source] : undefined);

/** Says how to find the difference behind `error`. It's looked for only when the error ends a trial. */
export function noteMismatch(error: unknown, find: Find) {
  if (error instanceof Error && Object.isExtensible(error))
    Object.defineProperty(error, source, { value: find, configurable: true });
}
/** For an error that takes the place of the one from the matcher, and has its message. */
export function passMismatch(from: unknown, to: Error) {
  const find = findOf(from);
  if (find) noteMismatch(to, find);
}
/** Undefined when nothing can be said for sure. It must never replace the failure itself, so it doesn't throw. */
export function mismatchOf(error: unknown): Mismatch | undefined {
  try {
    return findOf(error)?.();
  } catch {
    return undefined;
  }
}

/** The path as code would have it, such as `skipped[0].name`. */
export function pathText(path: Mismatch['path']) {
  const steps = path.map((step) =>
    typeof step === 'string' && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(step) ? '.' + step : `[${JSON.stringify(step)}]`,
  );
  return steps.join('').replace(/^\./, '');
}
/** Text has quotes and a value of another type has none, so `"3"` and `3` stay different. */
export function sideText(side: MismatchSide) {
  if ('missing' in side) return '(nothing)';
  if ('text' in side) return side.text;
  return side.value === '[REDACTED]' ? side.value : JSON.stringify(side.value);
}
export const mismatchLines = ({ path, expected, actual }: Mismatch) => [
  ...(path.length ? ['Property  ' + pathText(path)] : []),
  'Expected  ' + sideText(expected),
  'Actual    ' + sideText(actual),
];
/** On one line, for a message. */
export const mismatchText = ({ path, expected, actual }: Mismatch) =>
  `${path.length ? pathText(path) + ': ' : ''}expected ${sideText(expected)}, actual ${sideText(actual)}`;
