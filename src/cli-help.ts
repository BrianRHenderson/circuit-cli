// The text of `circuit help`, made from the command table.
import { commandFlags, type Flag } from './cli-flags.js';
import type { Command } from './commands/types.js';

/** Two columns, with the second one aligned. A left side that is too wide gets its own line. */
function columns(rows: readonly (readonly [string, string])[]) {
  const longest = 30;
  const width = Math.max(...rows.map(([left]) => left.length).filter((length) => length <= longest));
  return rows
    .map(
      ([left, right]) =>
        '  ' + (left.length > width ? left + '\n  ' + ' '.repeat(width) : left.padEnd(width)) + '  ' + right,
    )
    .join('\n');
}

const signature = (command: Command) => [command.name, command.usage].filter(Boolean).join(' ');
const flagRow = (flag: Flag) => [flag.name + (flag.value ? ' ' + flag.value : ''), flag.help] as const;

export function overview(commands: readonly Command[]) {
  return `Usage: circuit <command> [options]

Commands:
${columns(commands.map((command) => [signature(command), command.summary]))}

Run circuit help <command> for a command's options.`;
}

export function commandHelp(command: Command) {
  const flags = commandFlags({ flags: command.helpFlags ?? command.flags, project: command.project });
  return [
    'Usage: circuit ' + signature(command),
    command.details ?? command.summary + '.',
    flags.length ? 'Options:\n' + columns(flags.map(flagRow)) : undefined,
    command.notes,
  ]
    .filter(Boolean)
    .join('\n\n');
}
