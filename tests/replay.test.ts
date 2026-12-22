import { describe, expect, test } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sourceCliArgs } from './support/source-cli.js';
import { spawnSync } from 'node:child_process';
import { runAgent } from '../src/core.js';
import { loadExecutions, safeEvidence } from '../src/evidence.js';

const root = resolve(import.meta.dirname, '..');
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'circuit-replay-'));
  const record = await runAgent(() => 'ok', { input: null });
  const json = JSON.stringify(record);
  await mkdir(join(dir, 'nested'));
  await writeFile(join(dir, 'a.json'), json);
  await writeFile(join(dir, 'nested', 'b.jsonl'), '\n' + json + '\n{bad\n\n' + json + '\n');
  await writeFile(join(dir, 'notes.txt'), 'not an artifact');
  return { dir, record, json };
}
function cli(dir: string, check: string, ...flags: string[]) {
  return spawnSync(process.execPath, sourceCliArgs('replay', dir, '--check', check, ...flags), {
    cwd: root,
    encoding: 'utf8',
  });
}
describe('single-file replay and inspect', { timeout: 30000 }, () => {
  test('replay validates the whole file before calling the check', async () => {
    const { dir, json } = await fixture();
    const file = join(dir, 'duplicate.jsonl');
    const check = join(dir, 'check.mjs');
    await writeFile(file, json + '\n' + json);
    await writeFile(check, "export default () => console.error('check called');");
    const result = cli(file, check);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('record 2: Duplicate execution ID');
    expect(result.stderr).not.toContain('check called');
    expect(result.stdout).toBe('');
  });

  test('inspect prints each redacted JSONL record in order with indentation', async () => {
    const { dir } = await fixture();
    const file = join(dir, 'records.jsonl');
    const config = join(dir, 'redaction.config.ts');
    const records = await Promise.all(['first', 'second'].map((input) => runAgent(() => 'private-value', { input })));
    await writeFile(file, records.map((record) => JSON.stringify(record)).join('\n'));
    await writeFile(config, "export default { redaction: { secrets: ['private-value'] } }");
    const result = spawnSync(process.execPath, sourceCliArgs('inspect', file, '--circuit-config', config), {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('private-value');
    const expected = records.map((record) =>
      JSON.stringify(safeEvidence(record, { secrets: ['private-value'] }), null, 2),
    );
    expect(result.stdout).toBe(expected.join('\n') + '\n');
  });
});

describe('directory replay', { timeout: 30000 }, () => {
  test('keeps valid neighbors and source locations around invalid lines', async () => {
    const { dir, record } = await fixture();
    const check = join(dir, 'check.mjs');
    await writeFile(check, 'export default () => true;');
    const result = cli(dir, check, '--reporter', 'json');
    expect(result.status, result.stderr).toBe(2);
    const report = JSON.parse(result.stdout);
    expect(report.results.map((r: any) => [r.source, r.line, r.verdict])).toEqual([
      ['a.json', 1, 'pass'],
      ['nested/b.jsonl', 2, 'pass'],
      ['nested/b.jsonl', 3, 'error'],
      ['nested/b.jsonl', 5, 'pass'],
    ]);
    expect(report.results.filter((r: any) => r.id === record.id)).toHaveLength(3);
    expect(report.counts).toEqual({
      pass: 3,
      fail: 0,
      inconclusive: 0,
      error: 1,
    });
    expect(report.exitCode).toBe(2);
    await expect(loadExecutions(join(dir, 'nested', 'b.jsonl'))).rejects.toThrow();
  });
  test('failure outranks inconclusive and checks run in sorted order', async () => {
    const { dir, json } = await fixture();
    await writeFile(join(dir, 'nested', 'b.jsonl'), json + '\n' + json + '\n');
    const check = join(dir, 'check.mjs');
    await writeFile(
      check,
      "let n = 0; export default () => ({ verdict: ++n === 1 ? 'inconclusive' : n === 2 ? 'fail' : 'pass' });",
    );
    const result = cli(dir, check, '--reporter', 'json');
    expect(result.status, result.stderr).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.results.map((r: any) => r.verdict)).toEqual(['inconclusive', 'fail', 'pass']);
    expect(report.counts).toEqual({
      pass: 1,
      fail: 1,
      inconclusive: 1,
      error: 0,
    });
  });
  test("reads an evidence folder, without Circuit's baselines and attachments", async () => {
    const { json } = await fixture();
    const dir = await mkdtemp(join(tmpdir(), 'circuit-evidence-'));
    for (const folder of ['runs', 'baselines', 'attachments/a', 'other/baselines'])
      await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, 'runs', 'one.json'), json);
    await writeFile(join(dir, 'baselines', 'main.json'), '{"version":5,"cases":[]}');
    await writeFile(join(dir, 'attachments', 'a', 'log.json'), '{}');
    // Not beside a runs folder, so it may hold records.
    await writeFile(join(dir, 'other', 'baselines', 'old.json'), json);
    const check = join(dir, 'check.mjs');
    await writeFile(check, 'export default () => true');
    const result = cli(dir, check, '--reporter', 'json');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).results.map((r: any) => r.source)).toEqual([
      'other/baselines/old.json',
      'runs/one.json',
    ]);
  });
  test('rejects empty discovery and invalid check exports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-empty-'));
    const check = join(dir, 'check.mjs');
    await writeFile(check, 'export default 4');
    const bad = cli(join(dir, 'does-not-exist'), check, '--reporter', 'json');
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('Replay needs --check');
    await writeFile(check, 'export default () => true');
    const empty = cli(dir, check, '--reporter', 'json');
    expect(empty.status).toBe(2);
    expect(empty.stderr).toContain('No execution artifacts');
  });
  test('redacts paths, values and thrown errors while continuing after exceptions', async () => {
    const { dir, json } = await fixture();
    const source = join(dir, 'secret-source.json');
    await writeFile(source, json);
    await writeFile(join(dir, 'nested', 'b.jsonl'), json + '\n' + json);
    const config = join(dir, 'redaction.config.ts');
    await writeFile(config, "export default { redaction: { secrets: ['secret', 'pass'] } }");
    const check = join(dir, 'check.mjs');
    await writeFile(
      check,
      "let n=0; export default () => { if (++n === 1) { const e = new Error('secret failure'); e.name='AssertionError'; throw e; } if (n === 2) return { verdict: 'bogus' }; return { verdict: 'pass', value: 'secret' }; }",
    );
    const result = cli(dir, check, '--reporter', 'json', '--circuit-config', config);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stdout).not.toContain('secret');
    const report = JSON.parse(result.stdout);
    expect(report.results.map((r: any) => r.verdict)).toEqual(['fail', 'error', 'pass', 'pass']);
    expect(report.results[0].error).toContain('[REDACTED]');
    expect(report.results[3].source).toBe('[REDACTED]-source.json');
    expect(report.counts).toEqual({
      pass: 2,
      fail: 1,
      inconclusive: 0,
      error: 1,
    });
  });
  test('ignores links and reports empty artifacts', async () => {
    const { dir, json } = await fixture();
    await writeFile(join(dir, 'nested', 'b.jsonl'), '  \n\n');
    const outside = await mkdtemp(join(tmpdir(), 'circuit-outside-'));
    await writeFile(join(outside, 'outside.json'), json);
    await symlink(outside, join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const check = join(dir, 'check.mjs');
    await writeFile(check, 'export default () => true');
    const result = cli(dir, check, '--reporter', 'json');
    expect(result.status, result.stderr).toBe(2);
    const report = JSON.parse(result.stdout);
    expect(report.results.map((r: any) => [r.source, r.line, r.verdict])).toEqual([
      ['a.json', 1, 'pass'],
      ['nested/b.jsonl', 1, 'error'],
    ]);
  });
  test('retains later rows when a discovered artifact becomes unreadable', async () => {
    const { dir, json } = await fixture();
    await writeFile(join(dir, 'z.json'), json);
    const check = join(dir, 'check.mjs');
    await writeFile(
      check,
      `import { rename } from 'node:fs/promises';
      let calls = 0;
      export default async function check() {
        if (++calls === 1) {
          await rename(new URL('./nested/b.jsonl', import.meta.url), new URL('./nested/moved.txt', import.meta.url));
        }
        return true;
      }`,
    );
    const result = cli(dir, check, '--reporter', 'json');
    expect(result.status, result.stderr).toBe(2);
    const report = JSON.parse(result.stdout);
    expect(report.results.map((r: any) => [r.source, r.line, r.verdict])).toEqual([
      ['a.json', 1, 'pass'],
      ['nested/b.jsonl', null, 'error'],
      ['z.json', 1, 'pass'],
    ]);
  });
  test('file and directory checks share verdicts, counts and continuation after bad results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-verdicts-'));
    const file = join(dir, 'cases.jsonl');
    const check = join(dir, 'check.mjs');
    const verdicts = ['fail', 'pass', 'pass', 'inconclusive', 'error', 'error', 'pass'];
    const records = [];
    for (const input of verdicts) records.push(JSON.stringify(await runAgent(() => 'ok', { input })));
    await writeFile(file, records.join('\n\n'));
    await writeFile(
      check,
      [
        "const values = [false, null, undefined, { verdict: 'inconclusive' }, { verdict: 'bad' }, 1n, true];",
        'export default () => values.shift();',
      ].join('\n'),
    );

    for (const path of [file, dir]) {
      const result = cli(path, check, '--reporter', 'json');
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toBe('');
      const report = JSON.parse(result.stdout);
      expect(report.counts).toEqual({ pass: 3, fail: 1, inconclusive: 1, error: 2 });
      expect(report.exitCode).toBe(2);
      expect(report.results).toMatchObject(
        verdicts.map((verdict, index) => ({
          verdict,
          line: 2 * index + 1,
          source: path === file ? file : 'cases.jsonl',
        })),
      );
      expect(report.results[4].error).toBe('Invalid replay verdict.');
      expect(report.results[5].error).toMatch(/BigInt/i);
    }
  });

  test('preserves ordinary single-file output and supports explicit JSON reporting', async () => {
    const { dir } = await fixture();
    const check = join(dir, 'check.mjs');
    await writeFile(check, 'export default () => true');
    const file = join(dir, 'a.json');
    const ordinary = cli(file, check);
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(JSON.parse(ordinary.stdout)).toMatchObject({
      mode: 'replay',
      verdict: 'pass',
      value: true,
    });
    const json = cli(file, check, '--reporter', 'json');
    expect(json.status, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      counts: { pass: 1, fail: 0, inconclusive: 0, error: 0 },
      exitCode: 0,
      results: [{ source: file, line: 1, mode: 'replay', verdict: 'pass' }],
    });
  });
});
