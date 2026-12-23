import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { ExperimentVariable } from '../case-fingerprints.js';
import { loadReport } from '../report-reader.js';
import { renderComparison } from '../viewer-comparison.js';
import { readHistory, renderHistory } from '../viewer-history.js';
import { renderReport } from '../viewer.js';
import { isSameFile } from './same-file.js';
import { defineCommand } from './types.js';

/** The reports in a folder, or undefined for a path that isn't one. */
async function reportsIn(path: string): Promise<string[] | undefined> {
  // A missing file gets its error when it's read.
  if (!(await stat(path).catch(() => undefined))?.isDirectory()) return undefined;
  const files = (await readdir(path)).filter((name) => name.endsWith('.json')).sort();
  if (!files.length) throw Error('No JSON reports in ' + path + '.');
  return files;
}

export const reportCommand = defineCommand({
  name: 'report',
  usage: '<report.json> [<later.json>] --out <page.html>',
  summary: 'Write saved JSON reports as an HTML page',
  details: `Reads reports from circuit test --output json=<path>, and writes one HTML file that works offline.
One report gives the numbers of every test, and the evidence of each trial that didn't pass.
Two reports are compared, the earlier one first. A folder gives the history of the reports in it.
Exits with 0 when the page is written, also when tests in a report failed.`,
  flags: [
    { name: '--out', value: '<path>', help: 'The HTML file. A file that is there is replaced' },
    { name: '--experiment', value: '<names>', help: 'What changed on purpose, such as requestedModel,promptHash' },
  ],
  project: false,
  async run({ args, flags }) {
    const [first, second] = args;
    const out = flags.value('--out');
    const names = flags.value('--experiment')?.split(',');
    if (!first || args.length > 2) throw Error('Specify one JSON report, two to compare, or a folder of reports.');
    if (out === undefined) throw Error('Add --out <path> for the HTML page.');
    const files = second === undefined ? await reportsIn(first) : undefined;
    if (names && !files && second === undefined) throw Error('--experiment needs two reports, or a folder of reports.');
    if (second !== undefined && isSameFile(first, second))
      throw Error('Both reports are the same file: ' + first + '.');
    for (const input of files ? files.map((file) => join(first, file)) : args)
      if (isSameFile(input, out)) throw Error('--out would replace the report ' + input + '. Use another path.');
    // `pairReports` checks the names.
    const experiment = (names ?? []) as ExperimentVariable[];
    // Everything is read and rendered before the write, so a bad report leaves an older page as it is.
    let page: string;
    if (files) {
      const history = await readHistory(files, (file) => loadReport(join(first, file)), experiment);
      page = renderHistory(basename(resolve(first)), history, experiment);
    } else if (second === undefined) page = renderReport(basename(first), await loadReport(first));
    else page = renderComparison([first, second], await loadReport(first), await loadReport(second), experiment);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, page);
    console.log('Wrote ' + out);
  },
});
