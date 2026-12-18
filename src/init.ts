// `circuit init`: writes a starter config and keeps saved evidence out of git.
import { existsSync } from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveConfig } from './config.js';
import { manifest } from './package.js';

export const starterConfig =
  "import { defineConfig } from '" +
  manifest.name +
  "/config';\n\nexport default defineConfig({ artifacts: 'on-failure' });\n";

/**
 * Adds the evidence folder to an existing `.gitignore`. Returns what happened, so the caller can
 * tell the user: 'added', 'present' (already ignored) or 'missing' (no .gitignore to edit).
 */
export async function ignoreEvidence(cwd = process.cwd()): Promise<'added' | 'present' | 'missing'> {
  const file = resolve(cwd, '.gitignore');
  if (!existsSync(file)) return 'missing';
  const folder = resolveConfig().directory.replace(/^\.\//, '').replace(/\/$/, '');
  const text = await readFile(file, 'utf8');
  // `.circuit`, `/.circuit/`, `.circuit/*` and `.circuit/**` all ignore the folder.
  const entry = (line: string) => line.trim().replace(/^\//, '').replace(/\/(\*\*?)?$/, '');
  if (text.split(/\r?\n/).some((line) => entry(line) === folder)) return 'present';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  await appendFile(file, (text === '' || text.endsWith('\n') ? '' : eol) + folder + '/' + eol);
  return 'added';
}

/** Runs `circuit init` in `cwd` and returns the lines to print. */
export async function init(cwd = process.cwd()): Promise<string[]> {
  await writeFile(resolve(cwd, 'circuit.config.ts'), starterConfig, { flag: 'wx' });
  const lines = ['Created circuit.config.ts'];
  const folder = resolveConfig().directory;
  const ignored = await ignoreEvidence(cwd);
  if (ignored === 'added') lines.push('Added ' + folder + '/ to .gitignore');
  if (ignored === 'missing') lines.push('Tip: add ' + folder + '/ to .gitignore. Circuit saves evidence there.');
  return lines;
}
