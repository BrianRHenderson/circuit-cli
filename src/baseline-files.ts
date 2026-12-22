// Baselines on disk, and what one `circuit test` command does with them.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { BaselineChecks } from './config.js';
import { errorMessage } from './records.js';
import { renameOver } from './rename-over.js';
import { plural } from './report-terminal.js';
import {
  applyBaselineChecks,
  baselineData,
  compareBaseline,
  parseBaseline,
  type Baseline,
  type BaselineData,
  type RunReport,
} from './report.js';
import type { StateIgnore } from './state-compare.js';

function baselinePath(directory: string, name: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name))
    throw Error('Invalid baseline name. Use only letters, digits, underscores and hyphens.');
  return join(directory, 'baselines', name + '.json');
}
const alreadyExists = (name: string, path: string) =>
  Error(`Baseline ${name} already exists (${path}). Add --update-baseline to replace it, or use another name.`);

/** Throws when a baseline can't be saved under `name`, so a run can stop before it starts. */
export function checkBaselineTarget(directory: string, name: string, update = false) {
  const path = baselinePath(directory, name);
  if (!update && existsSync(path)) throw alreadyExists(name, path);
}

// What `link` fails with where hard links aren't supported. Windows reports EISDIR on FAT and exFAT.
const NO_HARD_LINKS = ['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP', 'EISDIR'];
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';

/** Writes `content` beside `path`, lets `publish` move it into place, and leaves no temporary file. */
async function writeThroughTemporary(path: string, content: string, publish: (temporary: string) => Promise<void>) {
  // Never reused: after a crash an old temporary file can be a hard link to a published baseline.
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content);
    await publish(temporary);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** Creates `path` with `content`, and removes it again if the write fails. Fails if it exists. */
async function writeExclusive(path: string, content: string) {
  const file = await open(path, 'wx');
  try {
    try {
      await file.writeFile(content);
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

/** Gives the temporary file the name `path`. Unlike a rename, a hard link never replaces a file. */
async function publishNew(temporary: string, path: string, content: string) {
  try {
    await link(temporary, path);
  } catch (error) {
    if (!NO_HARD_LINKS.includes(errorCode(error))) throw error;
    await writeExclusive(path, content);
  }
}

/** Saves a baseline and returns its path. An existing one is replaced only with `update`. */
export async function saveBaseline(
  directory: string,
  name: string,
  data: BaselineData,
  { update = false }: { update?: boolean } = {},
) {
  const path = baselinePath(directory, name);
  const content = JSON.stringify(data, null, 2);
  await mkdir(join(directory, 'baselines'), { recursive: true });
  const publish = update
    ? (temporary: string) => renameOver(temporary, path)
    : (temporary: string) => publishNew(temporary, path, content);
  try {
    await writeThroughTemporary(path, content, publish);
  } catch (error) {
    throw !update && errorCode(error) === 'EEXIST' ? alreadyExists(name, path) : error;
  }
  return path;
}

/** Reads a saved baseline. */
export async function loadBaseline(directory: string, name: string): Promise<Baseline> {
  const path = baselinePath(directory, name);
  if (!existsSync(path)) throw Error(`Baseline ${name} not found (${path}). Save one with --save-baseline ${name}.`);
  try {
    return parseBaseline(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : errorMessage(error);
    throw Error(`Baseline ${name} can't be used (${path}): ${reason}`, { cause: error });
  }
}

export interface BaselineOptions {
  directory: string;
  /** Name to save the run under. */
  save?: string;
  /** Lets `save` replace an existing baseline. */
  update?: boolean;
  /** Name of the baseline to compare the run with. */
  compare?: string;
  checks?: BaselineChecks;
  ignoreState?: StateIgnore;
}
/** What will be saved once the reports are out, or why nothing will be. */
export type PendingBaseline = { data: BaselineData } | { reason: string };

/** Why a finished run can't become a baseline, or undefined when it can. */
function unusableReason(report: RunReport, interrupted: boolean, comparisonFailed: boolean) {
  if (report.exitCode !== 2) return;
  if (interrupted) return 'the run was interrupted.';
  const errored = report.cases.filter((c) => c.verdict === 'error').length;
  if (errored) return plural(errored, 'test') + ' errored.';
  if (comparisonFailed) return 'the baseline comparison failed.';
  return 'the run had ' + plural(report.errors.length, 'error') + '.';
}

/**
 * The baselines one command uses. Opening them checks both names, so a bad one stops the command
 * before any test runs and can't cost a finished, possibly paid, run.
 */
export async function openBaselines({ directory, save, update, compare, checks, ignoreState }: BaselineOptions) {
  if (save) checkBaselineTarget(directory, save, update);
  const reference = compare ? await loadBaseline(directory, compare) : undefined;
  let finishedRun = false;
  const uncompared = new WeakSet<RunReport>();
  const fail = (report: RunReport, message: string) => {
    report.errors.push(message);
    report.exitCode = 2;
  };
  return {
    /** Adds the comparison to the report. A failed comparison becomes one of its errors. */
    compare(report: RunReport) {
      if (!reference) return;
      try {
        applyBaselineChecks(report, compareBaseline(reference, report, checks, ignoreState));
      } catch (error) {
        uncompared.add(report);
        fail(report, 'Baseline comparison failed: ' + errorMessage(error));
      }
    },
    /**
     * Works out what to save. Undefined when saving wasn't asked for, or on a later watch rerun.
     * It can fail the report, for example on duplicate case IDs, so call it before the reports are written.
     */
    prepare(report: RunReport, interrupted: boolean): PendingBaseline | undefined {
      // Only the first run is a candidate: a watch rerun reports just the files that ran again.
      if (!save || finishedRun) return;
      finishedRun = true;
      const reason = unusableReason(report, interrupted, uncompared.has(report));
      if (reason) return { reason };
      try {
        return { data: baselineData(report, ignoreState) };
      } catch (error) {
        fail(report, 'Baseline not saved: ' + errorMessage(error));
        return { reason: errorMessage(error) };
      }
    },
    /** Saves what `prepare` returned. Never throws: the reports are out, so it says what happened. */
    async write(pending: PendingBaseline): Promise<{ message: string; failed: boolean }> {
      if ('reason' in pending) return { message: 'Baseline not saved: ' + pending.reason, failed: false };
      try {
        const path = await saveBaseline(directory, save!, pending.data, { update });
        return { message: `Saved baseline ${save} (${path})`, failed: false };
      } catch (error) {
        return { message: 'Baseline not saved: ' + errorMessage(error), failed: true };
      }
    },
  };
}
