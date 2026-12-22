import { lstat, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { iterateExecutions, loadExecutions, replayExecution, safeEvidence } from '../artifacts.js';
import { redact, type Redaction } from '../redaction.js';
import type { Verdict } from '../matchers.js';
import { serializeError, type Execution } from '../records.js';
import { redactRecord } from '../redaction.js';
import { exitCode } from '../report.js';
import { classify } from '../trials.js';
import { defineCommand } from './types.js';

type Check = (record: Execution) => unknown;

interface ReplayResult {
  source: string;
  line: number | null;
  verdict: Verdict;
  id?: string;
  mode?: string;
  value?: unknown;
  error?: string;
}

function replayVerdict(value: unknown): Verdict {
  if (value === false) return 'fail';
  const verdict = (value as { verdict?: unknown } | null)?.verdict ?? 'pass';
  if (verdict === 'pass' || verdict === 'fail' || verdict === 'inconclusive' || verdict === 'error')
    return verdict;
  throw Error('Invalid replay verdict.');
}

function printReplayReport(results: ReplayResult[], code: number) {
  const counts = { pass: 0, fail: 0, inconclusive: 0, error: 0 };
  for (const result of results) counts[result.verdict]++;
  console.log(JSON.stringify({ results, counts, exitCode: code }));
}

// Directory discovery retains malformed rows alongside valid records.
async function replayDirectory(file: string, callback: Check, json: boolean, redaction: Redaction) {
  const results: ReplayResult[] = [];
  for await (const row of iterateExecutions(file)) {
    const source = String(redact(row.source, redaction));
    if ('error' in row) {
      results.push({
        source,
        line: row.line,
        verdict: 'error',
        error: row.error,
      });
      continue;
    }
    let id: string | undefined;
    try {
      const record = safeEvidence(row.record, redaction);
      id = record.id;
      const value = await callback(replayExecution(record));
      const verdict = replayVerdict(value);
      // Redact and ensure callback values can be serialized before retaining this row.
      const result = redactRecord(
        { source, line: row.line, id, mode: 'replay', verdict, value },
        redaction,
      ) as ReplayResult;
      result.verdict = verdict;
      JSON.stringify(result);
      results.push(result);
    } catch (error) {
      results.push({
        source,
        line: row.line,
        ...(id !== undefined ? { id } : {}),
        verdict: classify(error),
        error: String(redact(serializeError(error).message, redaction)),
      });
    }
  }
  const code = exitCode(results.map((r) => r.verdict));
  if (json) {
    printReplayReport(results, code);
  } else {
    for (const result of results) console.log(JSON.stringify(result));
  }
  process.exitCode = code;
}

// A single file is validated in full before the first callback runs.
async function replayFile(file: string, callback: Check, json: boolean, redaction: Redaction) {
  const records = await loadExecutions(file);
  const outcomes: Verdict[] = [];
  const results: ReplayResult[] = [];
  const lines =
    json && file.endsWith('.jsonl')
      ? (await readFile(file, 'utf8'))
          .split(/\r?\n/)
          .flatMap((line, index) => (line.trim() ? [index + 1] : []))
      : [1];
  for (const [index, raw] of records.entries()) {
    const record = safeEvidence(raw, redaction);
    try {
      const value = await callback(replayExecution(record));
      const verdict = replayVerdict(value);
      const result = redactRecord(
        { id: record.id, mode: 'replay', verdict, value },
        redaction,
      ) as Omit<ReplayResult, 'source' | 'line'>;
      result.verdict = verdict;
      const serialized = JSON.stringify(result);
      outcomes.push(verdict);
      if (json)
        results.push({
          ...result,
          source: String(redact(file, redaction)),
          line: lines[index]!,
        });
      else console.log(serialized);
    } catch (error) {
      const verdict = classify(error);
      outcomes.push(verdict);
      const message = String(redact(serializeError(error).message, redaction));
      if (json)
        results.push({
          source: String(redact(file, redaction)),
          line: lines[index]!,
          id: record.id,
          mode: 'replay',
          verdict,
          error: message,
        });
      else console.error(message);
    }
  }
  const code = exitCode(outcomes);
  if (json) printReplayReport(results, code);
  process.exitCode = code;
}

async function replay(file: string, check: string | undefined, reporter: string | undefined, redaction: Redaction) {
  if (reporter && reporter !== 'json') throw Error('Replay supports only --reporter json.');
  const callback = check ? (await import(pathToFileURL(resolve(check)).href)).default : undefined;
  if (typeof callback !== 'function')
    throw Error('Replay needs --check module.mjs exporting a default assertion or evaluator function.');
  const info = await lstat(file);
  if (info.isSymbolicLink() && (await stat(file)).isDirectory())
    throw Error('Replay does not follow symbolic links to directories.');
  const json = reporter === 'json';
  if (info.isDirectory()) return replayDirectory(file, callback, json, redaction);
  return replayFile(file, callback, json, redaction);
}

export const replayCommand = defineCommand({
  name: 'replay',
  usage: '<file|dir> --check <module.mjs>',
  summary: 'Re-check saved executions without calling the agent',
  flags: [
    { name: '--check', value: '<module.mjs>', help: 'Module whose default export checks one execution' },
    { name: '--reporter', value: 'json', help: 'Print one JSON object with every result' },
  ],
  project: true,
  async run({ args, flags, redaction }) {
    const [file] = args;
    if (!file || args.length > 1) throw Error('Specify an execution artifact.');
    await replay(file, flags.value('--check'), flags.value('--reporter'), redaction);
  },
});
