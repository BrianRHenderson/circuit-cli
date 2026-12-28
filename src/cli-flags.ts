// Reads a command's flags from the command line, and refuses the ones it doesn't know. Vitest's own
// parser accepts any flag, so without that check a typo such as --trails would be ignored.

export interface Flag {
  name: `--${string}`;
  /** Another spelling of the same flag. */
  alias?: `--${string}`;
  /** How help shows the value, such as `<n>`. Without it, the flag takes no value. */
  value?: string;
  /** Can be given more than once. */
  repeat?: boolean;
  help: string;
}

/** Flags of every command that loads the project's config. */
export const projectFlags = [
  { name: '--env-file', value: '<path>', help: 'Load environment variables first' },
  { name: '--circuit-config', value: '<path>', help: 'Config file (default circuit.config.ts)' },
] as const satisfies readonly Flag[];

export const commandFlags = (command: { flags: readonly Flag[]; project: boolean }): readonly Flag[] =>
  command.project ? [...command.flags, ...projectFlags] : command.flags;

/** The flags that were given. */
export interface TakenFlags<Name extends string = string> {
  has(name: Name): boolean;
  value(name: Name): string | undefined;
  /** Every value of a flag that can be repeated. */
  values(name: Name): readonly string[];
}

const spellings = (flags: readonly Flag[]) =>
  flags.flatMap((flag) => (flag.alias ? [flag.name, flag.alias] : [flag.name]));

const misused = (name: string) => Error('Option ' + name + ' was given twice, or with a value it does not take.');

/** Splits `args` into the values of `flags` and everything else, which keeps its order. */
export function takeFlags(args: readonly string[], flags: readonly Flag[]): { taken: TakenFlags; rest: string[] } {
  const values = new Map<string, string[]>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const flag = flags.find((candidate) => candidate.name === name || candidate.alias === name);
    if (!flag) {
      rest.push(arg);
      continue;
    }
    if ((values.has(flag.name) && !flag.repeat) || (equals >= 0 && !flag.value)) throw misused(name);
    const value = !flag.value ? undefined : equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (flag.value && (!value?.trim() || value.startsWith('--'))) throw Error('Missing value for ' + name);
    values.set(flag.name, [...(values.get(flag.name) ?? []), ...(value ? [value] : [])]);
  }
  const taken: TakenFlags = {
    has: (name) => values.has(name),
    value: (name) => values.get(name)?.[0],
    values: (name) => values.get(name) ?? [],
  };
  return { taken, rest };
}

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

/** The flag that `flag` is probably a typo of. Short names allow one edit, longer ones two. */
export function nearestFlag(flag: string, flags: readonly Flag[]): string | undefined {
  const name = normalize(flag);
  const [best] = spellings(flags)
    .map((candidate) => ({
      candidate,
      edits: distance(name, normalize(candidate)),
      length: normalize(candidate).length,
    }))
    .filter(({ edits, length }) => edits <= (Math.min(length, name.length) < 6 ? 1 : 2))
    .sort((a, b) => a.edits - b.edits);
  return best?.candidate;
}

/** The long flags in `args`, without their values, since those can hold anything. */
const flagNames = (args: readonly string[]) =>
  args.filter((arg) => /^--[^-]/.test(arg)).map((arg) => arg.split('=')[0]!);

/**
 * Throws on a leftover flag that looks like one of `flags`, on either side of `--`, because Circuit
 * reads its own flags on both.
 */
export function refuseLookalikes(rest: readonly string[], flags: readonly Flag[]) {
  for (const name of flagNames(rest)) {
    const nearest = nearestFlag(name, flags);
    if (nearest) throw Error('Unknown option ' + name + '. Did you mean ' + nearest + '?');
  }
}

/** Throws on any leftover flag. For a command that doesn't pass flags on. */
export function refuseFlags(
  rest: readonly string[],
  command: { name: string; flags: readonly Flag[]; project: boolean },
) {
  refuseLookalikes(rest, commandFlags(command));
  const unknown = rest.find((arg) => /^-./.test(arg));
  if (unknown) throw Error('Unknown option ' + unknown.split('=')[0] + '. Run circuit help ' + command.name + '.');
}

/** The names of the flags that Vitest gets. Leaves out those after `--`, which Vitest ignores. */
export function passedToVitest(rest: readonly string[]): string[] {
  const end = rest.indexOf('--');
  return [...new Set(flagNames(end < 0 ? rest : rest.slice(0, end)))];
}
