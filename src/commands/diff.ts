import { loadExecutions } from '../artifacts.js';
import { redactRecord } from '../redaction.js';
import { exitCode } from '../run-report.js';
import { compareTraces } from '../trace-diff.js';
import { defineCommand } from './types.js';

export const diffCommand = defineCommand({
  name: 'diff',
  usage: '<left> <right>',
  summary: 'Compare two saved executions',
  details: 'Compares two files with one saved execution each, and prints a verdict with findings as JSON.',
  flags: [],
  project: true,
  async run({ args, project, redaction }) {
    const [left, right] = args;
    if (!left || !right || args.length !== 2) throw Error('Specify exactly two execution artifacts.');
    const [a, b] = await Promise.all([loadExecutions(left), loadExecutions(right)]);
    if (a.length !== 1 || b.length !== 1) throw Error('Expected one execution per artifact.');
    const result = compareTraces(a[0]!, b[0]!, { ...redaction, ignoreState: project.state?.ignore });
    console.log(JSON.stringify(redactRecord(result, redaction), null, 2));
    process.exitCode = exitCode([result.verdict]);
  },
});
