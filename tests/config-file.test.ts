import { afterEach, describe, expect, test } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findConfigFile, loadProjectConfig } from '../src/config-file.js';
import manifest from '../package.json' with { type: 'json' };

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A project folder with an ESM package exported like circuit-cli/config, for a config to import. */
async function project(type?: 'module' | 'commonjs') {
  const dir = await mkdtemp(join(tmpdir(), 'circuit-config-'));
  dirs.push(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'consumer', ...(type ? { type } : {}) }));
  const pkg = join(dir, 'node_modules', 'esm-config');
  await mkdir(pkg, { recursive: true });
  await writeFile(
    join(pkg, 'package.json'),
    JSON.stringify({ name: 'esm-config', type: 'module', exports: { '.': manifest.exports['./config'] } }),
  );
  await mkdir(join(pkg, 'dist'));
  await writeFile(join(pkg, 'dist', 'config.js'), 'export const defineConfig = (config) => config;\n');
  return dir;
}
const config = "import { defineConfig } from 'esm-config';\nexport default defineConfig({ trials: 3 });\n";

describe('loadProjectConfig', { timeout: 20000 }, () => {
  test.each([
    ['no type', undefined],
    ['commonjs', 'commonjs'],
    ['module', 'module'],
  ] as const)('loads a TypeScript config in a package with %s', async (_, type) => {
    const dir = await project(type);
    await writeFile(join(dir, 'circuit.config.ts'), config);
    expect((await loadProjectConfig(undefined, dir)).trials).toBe(3);
  });

  test('finds circuit.config.mts when there is no .ts', async () => {
    const dir = await project();
    await writeFile(join(dir, 'circuit.config.mts'), config);
    expect(findConfigFile(dir)).toMatch(/circuit\.config\.mts$/);
    expect((await loadProjectConfig(undefined, dir)).trials).toBe(3);
  });

  test('returns an empty config when there is no file, and rejects a missing explicit path', async () => {
    const dir = await project();
    expect(await loadProjectConfig(undefined, dir)).toEqual({});
    await expect(loadProjectConfig('other.config.ts', dir)).rejects.toThrow('Missing other.config.ts');
  });

  test('names the file when the config throws', async () => {
    const dir = await project();
    await writeFile(join(dir, 'circuit.config.ts'), "throw new Error('broken on purpose');\n");
    await expect(loadProjectConfig(undefined, dir)).rejects.toThrow(
      /Could not load .*circuit\.config\.ts: .*broken on purpose/,
    );
  });

  test('names the file and the setting when a value is invalid', async () => {
    const dir = await project();
    await writeFile(join(dir, 'circuit.config.ts'), 'export default { trials: 0, trails: 2 };\n');
    const error = await loadProjectConfig(undefined, dir).catch((e: Error) => e);
    const message = (error as Error).message;
    expect(message).toMatch(/^Invalid config in .*circuit\.config\.ts:\n/);
    expect(message).toContain('Unrecognized key: "trails"');
    expect(message).toContain('at trials');
  });
});
