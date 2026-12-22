import { afterEach, describe, expect, test, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ignoreEvidence, init, starterConfig } from '../src/commands/init.js';
import { defineConfig } from '../src/config.js';
import { renameOver } from '../src/rename-over.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function folder(files: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'circuit-init-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  return dir;
}
/** Runs init and returns the lines it printed. */
async function initLines(dir: string) {
  const lines: string[] = [];
  await init(dir, (line) => lines.push(line));
  return lines;
}
const advice = [
  "If a script in package.json runs plain vitest, add this to its command, so it doesn't load Circuit's test files:",
  '  --exclude \\"**/*.circuit.test.*\\"',
];

describe('circuit init', () => {
  test('writes a config that includes Circuit test files and hints at fileConcurrency', async () => {
    const dir = await folder();
    await init(dir, () => {});
    expect(await readFile(join(dir, 'circuit.config.ts'), 'utf8')).toBe(starterConfig);
    expect(starterConfig).toContain("include: ['**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}']");
    expect(starterConfig).toContain('// fileConcurrency: 1,');
    expect(() =>
      defineConfig({ include: ['**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}'], artifacts: 'on-failure' }),
    ).not.toThrow();
  });

  test('prints the exclude and leaves package.json alone', async () => {
    const manifest = '{ "scripts": { "test": "vitest" } }';
    const dir = await folder({ 'package.json': manifest, '.gitignore': 'node_modules' });
    expect(await initLines(dir)).toEqual(['Created circuit.config.ts', 'Added .circuit/ to .gitignore', ...advice]);
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(manifest);
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n.circuit/\n');
    expect(await initLines(dir)).toEqual(['circuit.config.ts already exists, so it was left as it is.', ...advice]);
  });

  test('keeps a config with another extension', async () => {
    const dir = await folder({ 'circuit.config.mjs': 'export default { trials: 3 };\n' });
    expect((await initLines(dir))[0]).toBe('circuit.config.mjs already exists, so it was left as it is.');
    expect(existsSync(join(dir, 'circuit.config.ts'))).toBe(false);
  });

  test('leaves a missing .gitignore alone and prints a tip', async () => {
    const dir = await folder();
    expect((await initLines(dir))[1]).toMatch(/^Tip: add \.circuit\/ to \.gitignore/);
    expect(await ignoreEvidence(dir)).toBe('missing');
  });

  test.each(['.circuit', '/.circuit/', '.circuit/', '.circuit/*', '.circuit/**', '  .circuit/  '])(
    'treats %s as already ignored',
    async (line) => {
      expect(await ignoreEvidence(await folder({ '.gitignore': line + '\n' }))).toBe('present');
    },
  );

  test('keeps Windows line endings when it appends', async () => {
    const dir = await folder({ '.gitignore': 'node_modules\r\ndist' });
    expect(await ignoreEvidence(dir)).toBe('added');
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\r\ndist\r\n.circuit/\r\n');
    expect(await ignoreEvidence(dir)).toBe('present');
  });
});

describe('renameOver', () => {
  test('retries a transient busy error', async () => {
    const dir = await folder({ a: 'new', b: 'old' });
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(Error('busy'), { code: 'EBUSY' }));
    await renameOver(join(dir, 'a'), join(dir, 'b'));
    expect(await readFile(join(dir, 'b'), 'utf8')).toBe('new');
    expect(await readdir(dir)).toEqual(['b']);
  });
  test('fails at once on other errors', async () => {
    const dir = await folder();
    vi.mocked(rename).mockClear();
    await expect(renameOver(join(dir, 'missing'), join(dir, 'b'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(rename).toHaveBeenCalledTimes(1);
  });
});
