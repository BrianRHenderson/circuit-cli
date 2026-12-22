// `circuit init`: writes a starter config, keeps saved evidence out of git, and says how to keep
// Circuit's test files out of a project's own Vitest run.
import { existsSync } from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { findConfigFile } from '../config-file.js';
import { resolveConfig } from '../config.js';
import { manifest } from '../package.js';
import { circuitExclude, circuitInclude } from '../test-files.js';
import { defineCommand } from './types.js';

export const starterConfig =
  "import { defineConfig } from '" +
  manifest.name +
  "/config';\n\nexport default defineConfig({\n" +
  "  include: ['" +
  circuitInclude +
  "'],\n" +
  "  artifacts: 'on-failure',\n" +
  '  // fileConcurrency: 1, // one local model: run test files one at a time\n' +
  '});\n';

/** Escaped double quotes: the line goes into a JSON string in package.json, and Windows needs double quotes. */
const excludeFlag = `--exclude \\"${circuitExclude}\\"`;

const evidenceFolder = () => resolveConfig().directory.replace(/^\.\//, '').replace(/\/$/, '');

/**
 * Adds the evidence folder to an existing `.gitignore`. Returns what happened, so the caller can
 * tell the user: 'added', 'present' (already ignored) or 'missing' (no .gitignore to edit).
 */
export async function ignoreEvidence(cwd = process.cwd()): Promise<'added' | 'present' | 'missing'> {
  const file = resolve(cwd, '.gitignore');
  if (!existsSync(file)) return 'missing';
  const folder = evidenceFolder();
  const text = await readFile(file, 'utf8');
  // `.circuit`, `/.circuit/`, `.circuit/*` and `.circuit/**` all ignore the folder.
  const entry = (line: string) =>
    line
      .trim()
      .replace(/^\//, '')
      .replace(/\/(\*\*?)?$/, '');
  if (text.split(/\r?\n/).some((line) => entry(line) === folder)) return 'present';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  await appendFile(file, (text === '' || text.endsWith('\n') ? '' : eol) + folder + '/' + eol);
  return 'added';
}

/** Runs `circuit init` in `cwd`. `log` gets each line as soon as it's known. */
export async function init(cwd = process.cwd(), log: (line: string) => void = (line) => console.log(line)) {
  const existing = findConfigFile(cwd);
  if (existing) log(basename(existing) + ' already exists, so it was left as it is.');
  else {
    await writeFile(join(cwd, 'circuit.config.ts'), starterConfig, { flag: 'wx' });
    log('Created circuit.config.ts');
  }
  const ignored = await ignoreEvidence(cwd);
  if (ignored === 'added') log('Added ' + evidenceFolder() + '/ to .gitignore');
  if (ignored === 'missing') log('Tip: add ' + evidenceFolder() + '/ to .gitignore. Circuit saves evidence there.');
  log(
    "If a script in package.json runs plain vitest, add this to its command, so it doesn't load Circuit's test files:",
  );
  log('  ' + excludeFlag);
}

export const initCommand = defineCommand({
  name: 'init',
  summary: 'Create circuit.config.ts',
  details: `Creates circuit.config.ts, adds the evidence folder to .gitignore, and prints the --exclude to
add to a script that runs plain vitest. It doesn't change package.json.`,
  flags: [],
  project: false,
  async run({ args }) {
    if (args.length) throw Error('circuit init takes no arguments.');
    await init();
  },
});
