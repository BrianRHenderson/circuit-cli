import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { loadReport } from '../report-reader.js';
import { renderReport } from '../viewer.js';
import { isSameFile } from './same-file.js';
import { defineCommand } from './types.js';

export const reportCommand = defineCommand({
  name: 'report',
  usage: '<report.json> --out <page.html>',
  summary: 'Write a saved JSON report as an HTML page',
  details: `Reads a report from circuit test --output json=<path>, and writes one HTML file that works offline.
The page has the numbers of every test, and the evidence of each trial that didn't pass.
Exits with 0 when the page is written, also when tests in the report failed.`,
  flags: [{ name: '--out', value: '<path>', help: 'The HTML file. A file that is there is replaced' }],
  project: false,
  async run({ args, flags }) {
    const [input] = args;
    const out = flags.value('--out');
    if (!input || args.length !== 1) throw Error('Specify one JSON report, from circuit test --output json=<path>.');
    if (out === undefined) throw Error('Add --out <path> for the HTML page.');
    if (isSameFile(input, out)) throw Error('--out would replace the report ' + input + '. Use another path.');
    // Everything is read and rendered before the write, so a bad report leaves an older page as it is.
    const page = renderReport(basename(input), await loadReport(input));
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, page);
    console.log('Wrote ' + out);
  },
});
