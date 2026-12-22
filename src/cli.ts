#!/usr/bin/env node
import { existsSync } from 'node:fs';
import {
  commandFlags,
  refuseFlags,
  refuseLookalikes,
  takeFlags,
  type projectFlags,
  type TakenFlags,
} from './cli-flags.js';
import { commandHelp, overview } from './cli-help.js';
import { commands, findCommand } from './commands/index.js';
import type { Command } from './commands/types.js';
import { loadProjectConfig } from './config-file.js';
import { readableError } from './readable-error.js';
import { redact, type Redaction } from './redaction.js';

/** Applies to error messages too, once the config is loaded. */
let redaction: Redaction = {};

const asksForHelp = (args: readonly string[]) => args.includes('--help') || args.includes('-h');

async function help(name: string | undefined, args: readonly string[]) {
  if (name === undefined) return console.log(overview(commands));
  const command = findCommand(name);
  if (command.engineHelp && args.includes('--vitest')) return command.engineHelp();
  console.log(commandHelp(command));
}

/** Loads the config, after the variables in `--env-file`, because the config can read them. */
async function loadProject(flags: TakenFlags<(typeof projectFlags)[number]['name']>) {
  const file = flags.value('--env-file');
  if (file !== undefined) {
    if (!existsSync(file)) throw Error('Missing ' + file);
    process.loadEnvFile(file);
  }
  return loadProjectConfig(flags.value('--circuit-config'));
}

async function run(command: Command, args: readonly string[]) {
  const flags = commandFlags(command);
  const { taken, rest } = takeFlags(args, flags);
  if (command.passesFlags) refuseLookalikes(rest, flags);
  else refuseFlags(rest, command);
  const project = command.project ? await loadProject(taken) : {};
  redaction = project.redaction ?? {};
  await command.run({ args: rest, flags: taken, project, redaction });
}

async function main([name = 'test', ...args]: string[]) {
  if (name === '--help' || name === '-h') return help(undefined, args);
  if (name === 'help') {
    // `circuit help --help` and `circuit help help` ask about help itself.
    const topic = args.find((arg) => !arg.startsWith('-') && arg !== 'help');
    return help(topic, args);
  }
  if (asksForHelp(args)) return help(name, args);
  return run(findCommand(name), args);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(redact(readableError(error), redaction));
  process.exitCode = 2;
});
