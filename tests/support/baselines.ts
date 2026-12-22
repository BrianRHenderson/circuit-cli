import { loadBaseline, saveBaseline as save } from '../../src/baseline-files.js';
import type { BaselineChecks } from '../../src/config.js';
import { baselineData, compareBaseline as compare, type RunReport } from '../../src/report.js';
import type { StateIgnore } from '../../src/state-compare.js';

/** Saves a run as a baseline in one step, as `--save-baseline` does. */
export async function saveBaseline(dir: string, name: string, run: RunReport, ignoreState?: StateIgnore) {
  return save(dir, name, baselineData(run, ignoreState));
}
/** Loads a baseline and compares a run with it in one step, as `--compare` does. */
export async function compareBaseline(
  dir: string,
  name: string,
  run: RunReport,
  checks?: BaselineChecks,
  ignoreState?: StateIgnore,
) {
  return compare(await loadBaseline(dir, name), run, checks, ignoreState);
}
