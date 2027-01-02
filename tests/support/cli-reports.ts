import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunReport } from '../../src/run-report.js';
import type { CliSandbox } from './cli-sandbox.js';

/** One run of the built command, in the three formats that users get. */
export interface CliReports {
  code: number | null;
  text: string;
  xml: string;
  json: string;
  /** Where the JSON report is, for `loadReport`. */
  path: string;
  report: RunReport;
}

/** Runs `<name>.circuit.test.ts` in `folder` of a sandbox. It fails with the command's text when a report is missing. */
export function runReports({ dir, cli }: CliSandbox, name: string, { folder = '.', flags = [] as string[] } = {}) {
  const cwd = join(dir, folder);
  const [path, xml] = ['json', 'xml'].map((type) => join(cwd, [name, ...flags].join('') + '.' + type)) as [
    string,
    string,
  ];
  const args = ['test', name + '.circuit.test.ts', ...flags, '--output', 'json=' + path, '--output', 'junit=' + xml];
  return new Promise<CliReports>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
    });
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (text += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        const json = readFileSync(path, 'utf8');
        resolve({ code, text, json, path, xml: readFileSync(xml, 'utf8'), report: JSON.parse(json) as RunReport });
      } catch (error) {
        reject(Error(`exit ${code}\n${text}`, { cause: error }));
      }
    });
  });
}
