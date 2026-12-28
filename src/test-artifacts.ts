// What one test keeps on disk: the records of its attempts, and the files it attached.
import { constants } from 'node:fs';
import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { attachmentsFolder, runsFolder, safeEvidence, storeExecution } from './artifacts.js';
import type { Config } from './config.js';
import type { Execution } from './records.js';
import type { Attempt, TrialEnvironment } from './trials.js';

/** Copies `path` into `folder` without replacing a file: a second `log.txt` becomes `2-log.txt`. */
async function copyInto(folder: string, path: string) {
  await mkdir(folder, { recursive: true });
  for (let n = 1; ; n++) {
    const copy = join(folder, (n === 1 ? '' : n + '-') + basename(path));
    try {
      await copyFile(path, copy, constants.COPYFILE_EXCL);
      return copy;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/** One test owns the deferred records and the attachments across its trials and retries. */
export function testArtifacts(config: Pick<Config, 'artifacts' | 'directory' | 'redaction'>) {
  const store = (record: Execution) => storeExecution(record, join(config.directory, runsFolder), config.redaction);
  const attachments = (trialId: string) => join(config.directory, attachmentsFolder, trialId);
  const unsaved = new WeakSet<Execution>();
  /** The copies that Circuit made, by attempt. It deletes nothing else. */
  const attached = new Map<string, Set<string>>();

  async function capture(env: TrialEnvironment, record: Execution) {
    env.records.push(record);
    // In on-failure mode, records are written in finalize once the verdict is known.
    if (config.artifacts === 'on-failure') unsaved.add(record);
    else if (config.artifacts === 'always') {
      try {
        env.artifacts.push(await store(record));
      } catch (error) {
        // A test can catch run's rejection, but required evidence is still missing.
        env.fault(error);
        throw error;
      }
    }
  }

  const finished = new Set<string>();

  /**
   * Copies right away, because the test may change or remove the file before the verdict is known.
   * Works until `finalize`, so also in a cleanup, which runs after the attempt's signal is aborted.
   */
  async function attach(env: TrialEnvironment, path: string) {
    const refuseLate = () => {
      if (finished.has(env.trialId)) throw Error(`Can't attach ${path}: the trial has ended. Await attach.`);
    };
    refuseLate();
    const file = await stat(path).catch(() => undefined);
    if (!file?.isFile()) throw Error(`Can't attach ${path}: ${file ? 'it is not a file' : 'there is no such file'}.`);
    if (config.artifacts === 'never') return;
    const copies = attached.get(env.trialId) ?? new Set();
    attached.set(env.trialId, copies);
    const copy = await copyInto(attachments(env.trialId), path);
    // The test didn't wait for this copy, and nothing would list or remove it now.
    if (finished.has(env.trialId)) await rm(copy, { force: true });
    refuseLate();
    copies.add(copy);
    env.artifacts.push(copy);
  }

  async function finalize(result: Attempt) {
    finished.add(result.trialId);
    const copies = attached.get(result.trialId);
    if (config.artifacts === 'on-failure' && result.verdict === 'pass') {
      if (copies) {
        await rm(attachments(result.trialId), { recursive: true, force: true });
        result.artifacts = result.artifacts.filter((file) => !copies.has(file));
      }
    } else if (config.artifacts === 'on-failure') {
      const pending = result.records.filter((record) => unsaved.has(record));
      result.artifacts.push(...(await Promise.all(pending.map(store))));
    }
    result.records = result.records.map((record) => safeEvidence(record, config.redaction));
  }

  return { capture, attach, finalize };
}
