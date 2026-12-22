import type { Flag, projectFlags, TakenFlags } from '../cli-flags.js';
import type { CircuitConfig } from '../config.js';
import type { Redaction } from '../redaction.js';

type ProjectFlag = (typeof projectFlags)[number]['name'];

/** What a command gets once the command line is read. */
export interface CommandInput<Name extends string = string> {
  /** The arguments left after the command's own flags. */
  args: string[];
  flags: TakenFlags<Name | ProjectFlag>;
  /** The project's config file and its redaction. Both are empty for a command without `project`. */
  project: CircuitConfig;
  redaction: Redaction;
}

/** One entry of the command table. Help, flag checks and values all come from it. */
export interface Command {
  name: string;
  /** What follows the name in the usage line. */
  usage?: string;
  /** One line for the list of commands. */
  summary: string;
  /** Shown below the usage line in the command's own help. */
  details?: string;
  flags: readonly Flag[];
  /** The flags to show in help, when others are accepted but have no effect. */
  helpFlags?: readonly Flag[];
  /** Shown below the flags. */
  notes?: string;
  /** Loads the project's config, and takes `--circuit-config` and `--env-file`. */
  project: boolean;
  /** Passes flags that aren't Circuit's on to Vitest. Other commands refuse them. */
  passesFlags?: boolean;
  /** The help of the engine that gets those flags, for `--help --vitest`. */
  engineHelp?(): Promise<void>;
  run(input: CommandInput): Promise<void>;
}

/** Lets `run` read only the flags that the command defines. */
export function defineCommand<const Flags extends readonly Flag[]>(
  command: Omit<Command, 'flags' | 'run'> & {
    flags: Flags;
    run(input: CommandInput<Flags[number]['name']>): Promise<void>;
  },
): Command {
  return command;
}
