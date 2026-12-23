import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBaseline, openBaselines, saveBaseline } from '../src/baseline-files.js';
import { baselineData, type CaseReport, type RunReport } from '../src/run-report.js';

// Passes every call through, so a test can make one of them fail.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, link: vi.fn(actual.link), open: vi.fn(actual.open), writeFile: vi.fn(actual.writeFile) };
});
const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const fsError = (code: string) => Object.assign(Error(code + ': simulated'), { code });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'circuit-baselines-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const testCase = (id: string, verdict: CaseReport['verdict'] = 'pass'): CaseReport => ({
  id,
  name: id,
  location: id + '.test.ts:1',
  verdict,
  message: '',
});
const runOf = (...cases: CaseReport[]): RunReport => ({
  version: 2,
  cases,
  errors: [],
  exitCode: cases.some((c) => c.verdict === 'error') ? 2 : 0,
});
const file = (name: string) => join(dir, 'baselines', name + '.json');

test('a save is refused up front when the name is taken, and allowed with update', async () => {
  await saveBaseline(dir, 'main', baselineData(runOf(testCase('a'))));
  await expect(openBaselines({ directory: dir, save: 'main' })).rejects.toThrow(
    `Baseline main already exists (${file('main')}). Add --update-baseline to replace it, or use another name.`,
  );
  await expect(openBaselines({ directory: dir, save: '../main' })).rejects.toThrow('Invalid baseline name');

  const baselines = await openBaselines({ directory: dir, save: 'main', update: true });
  const pending = baselines.prepare(runOf(testCase('b')), false)!;
  expect(await baselines.write(pending)).toEqual({ message: `Saved baseline main (${file('main')})`, failed: false });
  expect((await loadBaseline(dir, 'main')).cases.map((c) => c.id)).toEqual(['b']);
  // No temporary file is left behind.
  expect(await readdir(join(dir, 'baselines'))).toEqual(['main.json']);
});

test('update also saves a baseline that does not exist yet', async () => {
  const baselines = await openBaselines({ directory: dir, save: 'new', update: true });
  expect((await baselines.write(baselines.prepare(runOf(testCase('a')), false)!)).failed).toBe(false);
  expect((await loadBaseline(dir, 'new')).cases).toHaveLength(1);
});

test('a create that fails partway leaves nothing behind', async () => {
  vi.mocked(writeFile).mockImplementationOnce(async (path) => {
    await actualFs.writeFile(path as string, '{');
    throw fsError('ENOSPC');
  });
  const data = baselineData(runOf(testCase('a')));
  await expect(saveBaseline(dir, 'main', data)).rejects.toThrow('ENOSPC');
  expect(await readdir(join(dir, 'baselines'))).toEqual([]);
});

test('saves without hard links, and still refuses a taken name', async () => {
  const data = baselineData(runOf(testCase('a')));
  vi.mocked(link).mockRejectedValueOnce(fsError('EPERM'));
  await saveBaseline(dir, 'main', data);
  vi.mocked(link).mockRejectedValueOnce(fsError('ENOTSUP'));
  await expect(saveBaseline(dir, 'main', data)).rejects.toThrow('Baseline main already exists');
  expect((await loadBaseline(dir, 'main')).cases).toHaveLength(1);
  expect(await readdir(join(dir, 'baselines'))).toEqual(['main.json']);
});

test('a failed write without hard links removes the file it created', async () => {
  vi.mocked(link).mockRejectedValueOnce(fsError('ENOSYS'));
  vi.mocked(open).mockImplementationOnce(async (path, flags) => {
    const handle = await actualFs.open(path, flags);
    handle.writeFile = () => Promise.reject(fsError('ENOSPC'));
    return handle;
  });
  await expect(saveBaseline(dir, 'main', baselineData(runOf(testCase('a'))))).rejects.toThrow('ENOSPC');
  expect(await readdir(join(dir, 'baselines'))).toEqual([]);
});

test('a failed update leaves the old baseline whole', async () => {
  // A directory in the target's place makes the final rename fail on every platform.
  await mkdir(join(file('main'), 'keep'), { recursive: true });
  await expect(saveBaseline(dir, 'main', baselineData(runOf(testCase('a'))), { update: true })).rejects.toThrow();
  expect(await readdir(join(dir, 'baselines'))).toEqual(['main.json']);
  expect(await readdir(file('main'))).toEqual(['keep']);
});

test('a missing or broken comparison baseline is refused up front', async () => {
  await expect(openBaselines({ directory: dir, compare: 'nope' })).rejects.toThrow(
    `Baseline nope not found (${file('nope')}). Save one with --save-baseline nope.`,
  );
  await mkdir(join(dir, 'baselines'));
  await writeFile(file('broken'), '{');
  await expect(openBaselines({ directory: dir, compare: 'broken' })).rejects.toThrow("Baseline broken can't be used");
});

test('a run can be compared with the baseline it replaces', async () => {
  await saveBaseline(dir, 'main', baselineData(runOf(testCase('old'))));
  const baselines = await openBaselines({ directory: dir, save: 'main', update: true, compare: 'main' });
  const run = runOf(testCase('new'));
  baselines.compare(run);
  await baselines.write(baselines.prepare(run, false)!);
  expect(run.comparison!.map((c) => [c.id, c.state])).toEqual([
    ['old', 'missing'],
    ['new', 'added'],
  ]);
  expect((await loadBaseline(dir, 'main')).cases.map((c) => c.id)).toEqual(['new']);
});

test('says why a run was not saved', async () => {
  // A fresh session per case, since only a session's first run can be saved.
  const reasonFor = async (run: RunReport, interrupted = false) => {
    const baselines = await openBaselines({ directory: dir, save: 'main' });
    return (await baselines.write(baselines.prepare(run, interrupted)!)).message;
  };
  expect(await reasonFor(runOf(testCase('a', 'error'), testCase('b')))).toBe('Baseline not saved: 1 test errored.');
  expect(await reasonFor({ ...runOf(testCase('a')), errors: ['x', 'y'], exitCode: 2 })).toBe(
    'Baseline not saved: the run had 2 errors.',
  );
  expect(await reasonFor({ ...runOf(testCase('a', 'error')), exitCode: 2 }, true)).toBe(
    'Baseline not saved: the run was interrupted.',
  );
  // A failing or inconclusive run is still a valid reference, as before.
  expect(await reasonFor({ ...runOf(testCase('a', 'fail')), exitCode: 1 })).toContain('Saved baseline main');
});

test('only the first run of a session can be saved, whatever its outcome', async () => {
  const baselines = await openBaselines({ directory: dir, save: 'main' });
  await baselines.write(baselines.prepare(runOf(testCase('a', 'error'), testCase('b')), false)!);
  // A clean rerun may hold only the files that changed, so it is not saved and nothing is said.
  expect(baselines.prepare(runOf(testCase('a')), false)).toBeUndefined();
  expect(existsSync(file('main'))).toBe(false);
});

test('duplicate case IDs become a report error instead of a crash', async () => {
  const saving = runOf(testCase('a'), testCase('a'));
  const save = await openBaselines({ directory: dir, save: 'main' });
  expect(save.prepare(saving, false)).toEqual({ reason: expect.stringContaining('Duplicate case ID') });
  expect(saving).toMatchObject({
    exitCode: 2,
    errors: [expect.stringContaining('Baseline not saved: Duplicate case ID')],
  });

  await saveBaseline(dir, 'reference', baselineData(runOf(testCase('a'))));
  const comparing = runOf(testCase('a'), testCase('a'));
  (await openBaselines({ directory: dir, compare: 'reference' })).compare(comparing);
  expect(comparing).toMatchObject({
    exitCode: 2,
    errors: [expect.stringContaining('Baseline comparison failed: Duplicate case ID')],
  });
});

test('blames a failed comparison, not the tests, for an unsaved run', async () => {
  await saveBaseline(dir, 'reference', baselineData(runOf(testCase('a'))));
  const baselines = await openBaselines({ directory: dir, save: 'main', compare: 'reference' });
  const run = runOf(testCase('a'), testCase('a'));
  baselines.compare(run);
  expect(baselines.prepare(run, false)).toEqual({ reason: 'the baseline comparison failed.' });
});

test('a write that fails after the run is reported, not thrown', async () => {
  const baselines = await openBaselines({ directory: dir, save: 'main' });
  const pending = baselines.prepare(runOf(testCase('a')), false)!;
  // Another run saves the same name in the meantime.
  await saveBaseline(dir, 'main', baselineData(runOf(testCase('other'))));
  const before = await readFile(file('main'), 'utf8');
  expect(await baselines.write(pending)).toEqual({
    message: expect.stringContaining('Baseline not saved: Baseline main already exists'),
    failed: true,
  });
  expect(await readFile(file('main'), 'utf8')).toBe(before);
});
