// Reads package.json files and rewrites single script values in place, for `circuit init`.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, constants, readFile, realpath, rename, rm, stat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { errorMessage } from '../../records.js';

/** Reads a package.json, or undefined when there is none or it can't be read as a JSON object. */
export async function readPackageJson(dir: string): Promise<Record<string, unknown> | undefined> {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return undefined;
  try {
    const value: unknown = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The major of a version or range such as `^3.2.7`, or undefined when it holds no number. */
export function majorOf(version?: string): number | undefined {
  const match = version?.match(/\d+/);
  return match ? Number(match[0]) : undefined;
}

/** One script to change from `before` to `after`. */
export interface ScriptEdit {
  script: string;
  before: string;
  after: string;
}

export interface EditResult<E extends ScriptEdit> {
  applied: E[];
  skipped: { edit: E; reason: string; recovery: 'retry' | 'manual' | 'check-file' }[];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Changes scripts in `dir`'s package.json by replacing each script's own JSON string, so the rest
 * of the file keeps its exact text. An edit is skipped when the script no longer equals `before`
 * or isn't written in the plain form init can find. The file is written to a temporary file and
 * renamed over the original, so an interrupted write can't leave it half written. Failures are
 * returned as skipped edits, never thrown.
 */
export async function editScripts<E extends ScriptEdit>(dir: string, edits: readonly E[]): Promise<EditResult<E>> {
  const result: EditResult<E> = { applied: [], skipped: [] };
  let tmp: string | undefined;
  const changed = Error('package.json changed during the update');
  try {
    // Write through a symlinked package.json to its target, so the link itself stays.
    const manifest = join(dir, 'package.json');
    const file = await realpath(manifest);
    await access(file, constants.W_OK);
    const raw = await readFile(file, 'utf8');
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
    let text = raw.slice(bom.length);
    const scriptsIn = (json: string) => (JSON.parse(json) as { scripts?: Record<string, unknown> }).scripts ?? {};
    const current = scriptsIn(text);
    for (const edit of edits) {
      if (current[edit.script] !== edit.before) {
        result.skipped.push({ edit, reason: 'it changed since init read it', recovery: 'retry' });
        continue;
      }
      const pattern = new RegExp('(' + escapeRegExp(JSON.stringify(edit.script)) + '\\s*:\\s*)' + escapeRegExp(JSON.stringify(edit.before)), 'g');
      const found = text.match(pattern)?.length ?? 0;
      if (found !== 1) {
        result.skipped.push({
          edit, recovery: 'manual',
          reason: found ? 'it appears more than once in the file' : "it's written in a form init can't edit safely",
        });
        continue;
      }
      text = text.replace(pattern, (_, key: string) => key + JSON.stringify(edit.after));
      result.applied.push(edit);
    }
    if (!result.applied.length) return result;
    // Never write a file that doesn't read back with exactly the intended scripts.
    const written = scriptsIn(text);
    for (const edit of result.applied) if (written[edit.script] !== edit.after) throw Error('the rewritten file did not read back');
    const mode = (await stat(file)).mode & 0o7777;
    const candidate = file + '.circuit-' + randomUUID() + '.tmp';
    const handle = await open(candidate, 'wx', mode);
    tmp = candidate;
    try {
      await handle.writeFile(bom + text);
      if (process.platform !== 'win32') await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await renameOver(tmp, file, async () => {
      // Best effort: a concurrent writer can still win between this check and rename.
      if ((await realpath(manifest)) !== file || (await readFile(file, 'utf8')) !== raw)
        throw changed;
    });
  } catch (error) {
    if (tmp) await rm(tmp, { force: true }).catch(() => {});
    const reason = 'writing package.json failed: ' + errorMessage(error);
    const recovery = error === changed ? 'retry' : 'check-file';
    for (const edit of edits) if (!result.skipped.some((s) => s.edit === edit)) result.skipped.push({ edit, reason, recovery });
    result.applied = [];
  }
  return result;
}

/**
 * Renames `from` over `to`. On Windows an editor, indexer or antivirus that has the file open makes
 * the rename fail with EPERM, EBUSY or EACCES for a moment, so it's retried for up to about a second.
 */
export async function renameOver(from: string, to: string, check?: () => Promise<void>) {
  const attempts = 6;
  for (let attempt = 1; ; attempt++) {
    await check?.();
    try {
      return await rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      await new Promise((done) => setTimeout(done, 30 * 2 ** attempt));
    }
  }
}
