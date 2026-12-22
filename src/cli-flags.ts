// Which of a test command's leftover flags look like a mistyped Circuit flag. Vitest's own parser
// accepts any flag, so without this check a typo such as --trails would be ignored.

/** Every flag `circuit test` and `circuit list` take themselves. Anything else goes to Vitest. */
export const testFlags = [
  '--mode',
  '--trials',
  '--min-pass-rate',
  '--concurrency',
  '--file-concurrency',
  '--timeout',
  '--retries',
  '--reporter',
  '--outputFile',
  '--output-file',
  '--save-baseline',
  '--update-baseline',
  '--compare',
  '--rerun',
  '--include-errors',
  '--include-inconclusive',
  '--allow-fallback-ids',
  '--env-file',
  '--circuit-config',
  '--verbose',
] as const;

const normalize = (flag: string) => flag.replaceAll('-', '').toLowerCase();

/** How many edits turn `a` into `b`. Swapping two adjacent characters is one edit, as it is one slip. */
function distance(a: string, b: string) {
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      current.push(
        Math.min(
          previous[j]! + 1,
          current[j - 1]! + 1,
          previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
          swapped ? beforePrevious[j - 2]! + 1 : Infinity,
        ),
      );
    }
    beforePrevious = previous;
    previous = current;
  }
  return previous[b.length]!;
}

/** The Circuit flag that `flag` is probably a typo of. Short names allow one edit, longer ones two. */
export function nearestFlag(flag: string): string | undefined {
  const name = normalize(flag);
  const [best] = testFlags
    .map((candidate) => ({ candidate, edits: distance(name, normalize(candidate)), length: normalize(candidate).length }))
    .filter(({ edits, length }) => edits <= (Math.min(length, name.length) < 6 ? 1 : 2))
    .sort((a, b) => a.edits - b.edits);
  return best?.candidate;
}

/** The long flags in `args`, without their values, since those can hold anything. */
const flagNames = (args: readonly string[]) =>
  args.filter((arg) => /^--[^-]/.test(arg)).map((arg) => arg.split('=')[0]!);

/** Throws on a leftover flag that looks like a Circuit flag. */
function refuseCircuitLookalike(flag: string) {
  if ((testFlags as readonly string[]).includes(flag))
    throw Error('Option ' + flag + ' was given twice, or with a value it does not take.');
  const nearest = nearestFlag(flag);
  if (nearest) throw Error('Unknown option ' + flag + '. Did you mean ' + nearest + '?');
}

/**
 * The names of the flags left for Vitest once Circuit has taken its own. Throws on one that looks
 * like a Circuit flag, on either side of `--`, because Circuit reads its own flags on both. Flags
 * after `--` are not returned, since Vitest ignores them.
 */
export function passedToVitest(args: readonly string[]): string[] {
  flagNames(args).forEach(refuseCircuitLookalike);
  const end = args.indexOf('--');
  return [...new Set(flagNames(end < 0 ? args : args.slice(0, end)))];
}
