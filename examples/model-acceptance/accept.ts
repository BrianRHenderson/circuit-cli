// Runs the suite once for each model, one after the other, and says whether all the evidence is there:
//
//   node accept.ts --live --revision <commit> [--out <new folder>]
//   node accept.ts --check <folder> --revision <commit> [--json]
//
// Exits 0 when everything passed, 1 when a trial proves that a model failed, 3 when evidence is missing or
// doesn't fit, and 2 when it couldn't start. Before Node 22.18, add --experimental-strip-types after node.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkAcceptance, describe, RUNS_FILE, type ModelRun } from './check.ts';
import { workload } from './workload.ts';

const usage = `Usage:
  node accept.ts --live --revision <commit> [--out <new folder>]   ask every model, then check
  node accept.ts --check <folder> --revision <commit> [--json]     check an earlier run again`;

// The folder with circuit.config.ts. The case IDs count from here, and so does Circuit's own .circuit folder.
const suite = import.meta.dirname;
// Next to the entry point, so it's the version that the checker and the tests import.
const circuit = fileURLToPath(new URL('cli.js', import.meta.resolve('circuit-cli/report')));

function readArguments() {
  const { values } = parseArgs({
    options: {
      live: { type: 'boolean', default: false },
      check: { type: 'string' },
      revision: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const { live, check, revision, out, json } = values;
  if (!revision || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(revision))
    throw Error('--revision needs the full commit that you want to accept, such as from git rev-parse HEAD.');
  if (live === (check !== undefined)) throw Error('Use --live to call the models, or --check for a finished run.');
  if (check === undefined ? json : out !== undefined) throw Error('--out goes with --live, and --json with --check.');
  return { check, revision, out, json };
}

/** Runs the suite for every model, whatever the ones before did, and keeps how each process ended. */
function runModels(directory: string) {
  const runs: ModelRun[] = [];
  for (const model of workload.models) {
    const report = model.replace(/[^\w.-]/g, '-') + '.json';
    const launchedAt = new Date().toISOString();
    const { status, signal } = spawnSync(
      process.execPath,
      [circuit, 'test', '--output', 'json=' + join(directory, report)],
      { cwd: suite, stdio: 'inherit', env: { ...process.env, ACCEPTANCE_MODEL: model } },
    );
    runs.push({ model, report, status, signal, launchedAt, endedAt: new Date().toISOString() });
    // After each one, so an interrupted run leaves what it knows.
    writeFileSync(join(directory, RUNS_FILE), JSON.stringify(runs, null, 2));
  }
}

/** A new folder for each run, so no earlier report can be taken for this one and no result is replaced. */
function createFolder(out: string | undefined) {
  const directory = out
    ? resolve(out)
    : join(suite, '.circuit', 'acceptance', new Date().toISOString().replaceAll(':', '-'));
  if (existsSync(directory)) throw Error(`${directory} already exists. Name a new folder.`);
  mkdirSync(dirname(directory), { recursive: true });
  mkdirSync(directory);
  return directory;
}

const exitCodes = { accepted: 0, failed: 1, incomplete: 3 };

try {
  const { check, revision, out, json } = readArguments();
  const directory = check === undefined ? createFolder(out) : resolve(check);
  if (check === undefined) runModels(directory);
  const result = await checkAcceptance(workload, revision, directory);
  if (check === undefined) writeFileSync(join(directory, 'acceptance.json'), JSON.stringify(result, null, 2));
  console.log(json ? JSON.stringify(result, null, 2) : describe(result));
  if (check === undefined) console.log(`\nEvidence: ${directory}`);
  process.exitCode = exitCodes[result.verdict];
} catch (error) {
  console.error(`${error instanceof Error ? error.message : error}\n\n${usage}`);
  process.exitCode = 2;
}
