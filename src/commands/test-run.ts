// What `circuit test` and `circuit list` share: the runner, and the settings its workers read.
import { resolve } from 'node:path';
import { passedToVitest } from '../cli-flags.js';
import { projectRoot } from '../config-file.js';
import { resolveConfig } from '../config.js';
import { projectProvenance } from '../provenance.js';
import type { WorkerSettings } from '../worker-settings.js';
import { cliSettings, type TestInput } from './test-flags.js';

/** Gives test workers their settings. A worker reads them when it loads a test file. */
function shareSettings(initial: WorkerSettings) {
  let settings = initial;
  const share = () => void (process.env.CIRCUIT_SETTINGS = JSON.stringify(settings));
  share();
  return (changes: Partial<WorkerSettings>) => {
    settings = { ...settings, ...changes };
    share();
  };
}

export async function prepareRun({ args, flags, project }: TestInput) {
  const cli = cliSettings(flags);
  const passed = passedToVitest(args);
  if (passed.length) console.error('Passed to Vitest: ' + passed.join(', '));
  const config = resolveConfig(project, cli);
  const root = projectRoot(flags.value('--circuit-config'));
  const readProvenance = () => projectProvenance(process.cwd(), resolve(config.directory));
  const updateSettings = shareSettings({ project, cli, root, metadata: await readProvenance() });
  // Loaded here, so that the other commands start without Vitest.
  const { createVitestRunner } = await import('../runner/vitest.js');
  const runner = createVitestRunner({
    args,
    include: config.include,
    exclude: config.exclude,
    fileConcurrency: config.fileConcurrency,
  });
  return {
    config,
    root,
    runner,
    updateSettings,
    refreshProvenance: async () => updateSettings({ metadata: await readProvenance() }),
  };
}

export type PreparedRun = Awaited<ReturnType<typeof prepareRun>>;
