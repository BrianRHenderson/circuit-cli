import { lstat } from 'node:fs/promises';
import { loadExecutions, safeEvidence } from '../artifacts.js';
import { defineCommand } from './types.js';

export const inspectCommand = defineCommand({
  name: 'inspect',
  usage: '<file>',
  summary: 'Print a saved execution, with redaction applied',
  flags: [],
  project: true,
  async run({ args, redaction }) {
    const [file] = args;
    if (!file || args.length > 1) throw Error('Specify an execution artifact.');
    await lstat(file);
    for (const record of await loadExecutions(file))
      console.log(JSON.stringify(safeEvidence(record, redaction), null, 2));
  },
});
