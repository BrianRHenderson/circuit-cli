import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadReport, parseReport, type SavedCase, type SavedReport } from '../src/report-reader.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

// Written by Circuit 0.36.0 (version 1) and 0.40.0 (version 2) from the same test file.
const fixture = (version: 1 | 2) => fileURLToPath(new URL(`fixtures/report-v${version}.json`, import.meta.url));
// Any, so a test can break one field.
const raw = (version: 1 | 2 = 2) => JSON.parse(readFileSync(fixture(version), 'utf8'));
const named = (report: SavedReport, name: string): SavedCase => report.cases.find((item) => item.name === name)!;

/** What a case shows apart from IDs, times and the version-dependent hashes. */
const outcome = ({ id, idSource, name, verdict, fixtureHash, configurationErrors, counts, trials }: SavedCase) => ({
  id,
  idSource,
  name,
  verdict,
  fixtureHash,
  configurationErrors,
  counts,
  trials: trials.map((trial) => ({
    trial: trial.trial,
    verdict: trial.verdict,
    evidence: trial.evidence,
    attempts: trial.attempts.map(({ verdict, error, evidence, records, findings }) => ({
      verdict,
      error,
      evidence,
      records: records.map(({ status, input, output, outputAvailable }) => ({
        status,
        input,
        output,
        outputAvailable,
      })),
      findings: findings.map(({ matcher, verdict, explanation }) => ({ matcher, verdict, explanation })),
    })),
  })),
});

describe('parseReport', () => {
  it('gives the same outcomes for the same tests in both versions', () => {
    const [one, two] = [parseReport(raw(1)), parseReport(raw(2))];
    expect([one.version, two.version]).toEqual([1, 2]);
    expect(one.exitCode).toBe(two.exitCode);
    // The skipped test has the runner's own ID, which may differ.
    const stable = (report: SavedReport) => report.cases.filter((item) => item.idSource === 'stable').map(outcome);
    expect(stable(one)).toHaveLength(5);
    expect(stable(one)).toEqual(stable(two));
  });

  it.each([1, 2] as const)('counts a retried trial once and keeps both attempts apart, in version %i', (version) => {
    const { counts, trials } = named(parseReport(raw(version)), 'passes on retry');
    expect(counts).toEqual({ planned: 1, passed: 1, failed: 0, errors: 0, inconclusive: 0, missing: 0, blocked: 0 });
    expect(trials).toHaveLength(1);
    expect(trials[0]).toMatchObject({ verdict: 'pass', evidence: 'recorded' });
    const [first, second] = trials[0]!.attempts;
    expect(first).toMatchObject({ verdict: 'error', error: expect.stringContaining('provider is down'), findings: [] });
    expect(first!.records.map((record) => record.status)).toEqual(['failed']);
    expect(second!.verdict).toBe('pass');
    expect(second!.records.map((record) => record.output)).toEqual(['try 2']);
    expect(second!.findings).toHaveLength(1);
  });

  it.each([1, 2] as const)(
    'tells empty output, blocked trials and missing evidence apart, in version %i',
    (version) => {
      const report = parseReport(raw(version));
      const empty = named(report, 'empty output').trials[0]!;
      expect(empty).toMatchObject({ verdict: 'pass', evidence: 'recorded' });
      expect(empty.attempts[0]!.records[0]).toMatchObject({ status: 'completed', outputAvailable: true, output: '' });

      const blocked = named(report, 'blocked');
      expect(blocked.trials.map((trial) => trial.evidence)).toEqual(['blocked', 'blocked']);
      expect(blocked.counts).toMatchObject({ errors: 2, blocked: 2, missing: 0 });
      expect(blocked.configurationErrors).toEqual([
        { message: expect.stringContaining('explicit live adapter'), blockedTrials: 2 },
      ]);

      const noRun = named(report, 'fails before a run');
      expect(noRun.trials[0]).toMatchObject({ verdict: 'error', evidence: 'missing' });
      expect(noRun.counts).toMatchObject({ errors: 1, blocked: 0 });
    },
  );

  it('keeps the records of an attempt that was blocked after a run', () => {
    const report = raw();
    const saved = report.cases.find((item: { name: string }) => item.name === 'empty output');
    Object.assign(saved.report.trials[0].attempts[0], { verdict: 'error', configurationError: true });
    const { counts, trials } = named(parseReport(report), 'empty output');
    expect(trials[0]).toMatchObject({ verdict: 'error', evidence: 'blocked' });
    expect(trials[0]!.attempts[0]!.records).toHaveLength(1);
    expect(counts).toMatchObject({ passed: 0, errors: 1, blocked: 1 });
  });

  it('counts planned trials that have no outcome', () => {
    const report = raw();
    report.cases[0].report.trials.pop();
    expect(parseReport(report).cases[0]!.counts).toMatchObject({ planned: 2, passed: 1, failed: 0, missing: 1 });
  });

  it('has no trials for a skipped test', () => {
    const skipped = named(parseReport(raw()), 'skipped');
    expect(skipped).toMatchObject({ verdict: 'skip', idSource: 'vitest', fixtureHash: null, trials: [] });
    expect(skipped.counts.planned).toBe(0);
  });

  it('works out where an ID came from when the report is too old to say', () => {
    const report = raw(1);
    for (const item of report.cases) delete item.idSource;
    const ids = parseReport(report).cases.map((item) => item.idSource);
    expect(ids).toEqual(parseReport(raw(1)).cases.map((item) => item.idSource));
  });

  it.each([
    [3, 'Unsupported report version 3. This version of Circuit reads versions 1 and 2.'],
    ['2', 'Unsupported report version "2".'],
    [undefined, 'Not a Circuit JSON report: it has no version.'],
  ])('refuses version %s before it reads anything else', (version, message) => {
    expect(() => parseReport({ version, cases: 'not read' })).toThrow(message);
  });

  it.each([null, 'text', []])('refuses %j, which is no report', (value) => {
    expect(() => parseReport(value)).toThrow('Not a Circuit JSON report');
  });

  it('says where a damaged report is wrong', () => {
    const noAttempts = raw();
    delete noAttempts.cases[1].report.trials[0].attempts;
    expect(() => parseReport(noAttempts)).toThrow(/^Invalid report: cases\.1\.report\.trials\.0\.attempts /);
    const badRecord = raw();
    badRecord.cases[1].report.trials[0].attempts[1].records[0].events.pop();
    expect(() => parseReport(badRecord)).toThrow(/cases\.1\.report\.trials\.0\.attempts\.1\.records\.0: Invalid exec/);
  });
});

describe('the built entry point', () => {
  let sandbox: CliSandbox;
  beforeAll(() => {
    sandbox = createCliSandbox('circuit-report-');
  }, 60_000);
  afterAll(() => sandbox?.remove());

  it('names the file in errors', async () => {
    const path = join(sandbox.dir, 'broken.json');
    writeFileSync(path, '{"version":9}');
    await expect(loadReport(path)).rejects.toThrow(`${path}: Unsupported report version 9.`);
    writeFileSync(path, '{');
    await expect(loadReport(path)).rejects.toThrow(path);
  });

  it('reads a report in plain Node, without loading Vitest', () => {
    const script = join(sandbox.dir, 'counts.mjs');
    writeFileSync(
      script,
      `import * as nodeModule from 'node:module';
       // Only newer Node versions have it. The others still check that the script runs.
       nodeModule.registerHooks?.({ resolve(name, context, next) {
         if (/^(vitest|vite)(\\/|$)/.test(name)) throw Error('loaded ' + name);
         return next(name, context);
       } });
       const { loadReport } = await import('./dist/report-reader.js');
       const report = await loadReport(process.argv[2]);
       for (const { name, counts } of report.cases) console.log(name + ': ' + counts.passed + '/' + counts.planned);`,
    );
    const result = spawnSync(process.execPath, [script, fixture(1)], { cwd: sandbox.dir, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.stdout.trim().split('\n').slice(0, 3)).toEqual([
      'single attempts: 1/2',
      'passes on retry: 1/1',
      'empty output: 1/1',
    ]);
  });
});
