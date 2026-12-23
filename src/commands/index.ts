import { diffCommand } from './diff.js';
import { initCommand } from './init.js';
import { inspectCommand } from './inspect.js';
import { listCommand } from './list.js';
import { replayCommand } from './replay.js';
import { reportCommand } from './report.js';
import { retiredHint } from './retired.js';
import { testCommand } from './test.js';
import type { Command } from './types.js';

/** Every command, in the order that `circuit help` lists them. */
export const commands: readonly Command[] = [
  initCommand,
  testCommand,
  listCommand,
  inspectCommand,
  replayCommand,
  diffCommand,
  reportCommand,
];

export function findCommand(name: string): Command {
  const command = commands.find((candidate) => candidate.name === name);
  if (!command) throw Error(retiredHint(name) ?? 'Unknown command ' + name + '. Run circuit --help.');
  return command;
}
