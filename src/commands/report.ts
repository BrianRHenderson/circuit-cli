import { mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { checkExperiment } from '../report-pairing.js';
import { loadReport } from '../report-reader.js';
import { renderComparison } from '../viewer-comparison.js';
import { readHistory, renderHistory } from '../viewer-history.js';
import { renderReport } from '../viewer.js';
import { isSameFile } from './same-file.js';
import { defineCommand } from './types.js';

// A missing file gets its error when it's read.
const isFolder = async (path: string) => !!(await stat(path).catch(() => undefined))?.isDirectory();

/** The names of the reports in a folder. */
async function reportsIn(folder: string): Promise<string[]> {
  const files: string[] = [];
  for (const name of (await readdir(folder)).sort()) {
    if (!name.endsWith('.json')) continue;
    const path = join(folder, name);
    const entry = await stat(path);
    if (entry.isDirectory()) continue;
    // Reading a pipe that nothing writes to never ends.
    if (!entry.isFile()) throw Error(path + " isn't a regular file.");
    files.push(name);
  }
  if (!files.length) throw Error('No JSON reports in ' + folder + '.');
  return files;
}

export const reportCommand = defineCommand({
  name: 'report',
  usage: '<report.json> [<later.json>] --out <page.html>',
  summary: 'Write saved JSON reports as an HTML page',
  details: `Reads reports from circuit test --output json=<path>, and writes one HTML file that works offline.
One report gives the numbers of every test, and the evidence of each trial that didn't pass.
Two reports are compared, the earlier one first. A folder gives the history of the reports in it.
Exits with 0 when the page is written, also when tests in a report failed.

To compare two models, both runs need tests with the same IDs:
https://brianrhenderson.github.io/circuit-cli/guide/ci#the-same-scenarios-for-another-model`,
  flags: [
    { name: '--out', value: '<path>', help: 'The HTML file. A file that is there is replaced' },
    { name: '--experiment', value: '<names>', help: 'What changed on purpose, such as requestedModel,promptHash' },
  ],
  project: false,
  async run({ args, flags }) {
    const [first, second] = args;
    const out = flags.value('--out');
    const experiment: readonly string[] = flags.value('--experiment')?.split(',') ?? [];
    if (!first || args.length > 2)
      throw Error(
        'Specify one JSON report, two to compare, or a folder of reports. For more than two, name their folder.',
      );
    if (out === undefined) throw Error('Add --out <path> for the HTML page.');
    // A folder can have no two runs to compare, so this can't wait for `pairReports`.
    checkExperiment(experiment);
    if (second !== undefined) {
      for (const path of args)
        if (await isFolder(path)) throw Error(path + ' is a folder. Name two report files, or only the folder.');
      if (isSameFile(first, second)) throw Error('Both reports are the same file: ' + first + '.');
    }
    // The real path, because `join` would take the `..` in `link/..` from the link and not from its target.
    const folder = second === undefined && (await isFolder(first)) ? await realpath(first) : undefined;
    const files = folder === undefined ? [] : await reportsIn(folder);
    if (experiment.length && folder === undefined && second === undefined)
      throw Error('--experiment needs two reports, or a folder of reports.');
    for (const input of folder === undefined ? args : files.map((file) => join(folder, file)))
      if (isSameFile(input, out)) throw Error('--out would replace the report ' + input + '. Use another path.');
    if (folder !== undefined && out.endsWith('.json'))
      throw Error("--out can't end in .json for a folder. The next history would read the page as a report.");
    // Everything is read and rendered before the write, so a bad report leaves an older page as it is.
    let page: string;
    if (folder !== undefined) {
      const history = await readHistory(files, (file) => loadReport(join(folder, file)), experiment);
      page = renderHistory(basename(folder), history, experiment);
    } else if (second === undefined) page = renderReport(basename(first), await loadReport(first));
    else page = renderComparison([first, second], await loadReport(first), await loadReport(second), experiment);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, page);
    console.log('Wrote ' + out);
  },
});
