import { redact } from '../redaction.js';
import { prepareRun } from './test-run.js';
import { passedOptions, testFlags, vitestHelp } from './test-flags.js';
import { defineCommand } from './types.js';

export const listCommand = defineCommand({
  name: 'list',
  usage: '[files] [options]',
  summary: 'List tests without running them',
  details: `Lists the tests that circuit test would run. It takes the same options, except --rerun, so you can
swap the command's name. The options that change the list or its output are below.`,
  flags: testFlags,
  helpFlags: [{ name: '--reporter', value: 'json', help: 'Print a JSON array of files and names' }],
  notes: passedOptions('list'),
  project: true,
  passesFlags: true,
  engineHelp: vitestHelp,
  async run(input) {
    if (input.flags.has('--rerun')) throw Error('--rerun requires the test command.');
    const { config, runner } = await prepareRun(input);
    try {
      const result = await runner.collect('selected');
      const cases = result.cases
        .filter((test) => test.mode !== 'skip')
        .map((test) => ({ file: redact(test.file, input.redaction), name: redact(test.fullName, input.redaction) }));
      if (!cases.length || result.errors.length) process.exitCode = 2;
      for (const message of result.errors) console.error(redact(message, input.redaction));
      if (!cases.length && !result.errors.length)
        console.error('No tests to run. None matched, or all of them are skipped.');
      if (config.reporters.includes('json')) console.log(JSON.stringify(cases));
      else if (cases.length) console.log(cases.map((test) => test.file + ' > ' + test.name).join('\n'));
    } finally {
      await runner.close();
    }
  },
});
