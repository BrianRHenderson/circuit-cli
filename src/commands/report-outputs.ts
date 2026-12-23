import type { Config } from '../config.js';
import { isSameFile } from './same-file.js';
import type { TestInput } from './test-flags.js';

type Format = Config['reporters'][number];

/** One report of a run. Without a `path`, it goes to stdout. */
export interface ReportOutput {
  format: Format;
  path?: string;
}

const isMachineFormat = (format: string): format is Exclude<Format, 'terminal'> =>
  format === 'json' || format === 'junit';

/** Reads `--output json=report.json`. */
function readOutput(text: string): ReportOutput {
  const equals = text.indexOf('=');
  const format = text.slice(0, Math.max(equals, 0));
  const path = text.slice(equals + 1);
  if (!isMachineFormat(format) || !path)
    throw Error('Invalid --output ' + JSON.stringify(text) + '. Use json=<path> or junit=<path>.');
  return { format, path };
}

/** The files that the flags name. */
function fileOutputs(reporters: readonly Format[], flags: TestInput['flags']): ReportOutput[] {
  const files = flags.values('--output').map(readOutput);
  const path = flags.value('--outputFile');
  if (path === undefined) return files;
  if (files.length) throw Error('Use --output for every report file, or only --outputFile.');
  const formats = reporters.filter(isMachineFormat);
  if (formats.length !== 1)
    throw Error(
      '--outputFile needs one machine reporter in --reporter. Use --output json=<path> or --output junit=<path>.',
    );
  return [{ format: formats[0]!, path }];
}

/** Refuses two reports for one file, where the second would replace the first. */
function checkSeparateFiles(files: readonly ReportOutput[]) {
  for (const [index, { path }] of files.entries()) {
    const other = files.slice(0, index).find((file) => isSameFile(file.path!, path!));
    if (other)
      throw Error(
        `Two reports have the same --output path: ${JSON.stringify(other.path)} and ${JSON.stringify(path)}.`,
      );
  }
}

/**
 * Where each report goes. A format with a file goes there, and doesn't have to be in `reporters`.
 * The rest of `reporters` goes to stdout, which has room for one report, or nothing could parse it.
 */
export function reportOutputs(reporters: readonly Format[], flags: TestInput['flags']): ReportOutput[] {
  const files = fileOutputs(reporters, flags);
  checkSeparateFiles(files);
  const printed = [...new Set(reporters)].filter((format) => !files.some((file) => file.format === format));
  if (printed.length > 1) {
    // One of them can stay on stdout: the terminal's, or else the first.
    const [stays] = printed.includes('terminal') ? ['terminal'] : printed;
    const files = printed.filter((format) => format !== stays).map((format) => '--output ' + format + '=<path>');
    throw Error(printed.join(' and ') + ' would mix on stdout. Add ' + files.join(' ') + '.');
  }
  return [...printed.map((format) => ({ format })), ...files];
}
