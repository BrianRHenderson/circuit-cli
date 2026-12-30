// Finds and loads the project's Circuit config file.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfigFromFile } from 'vite';
import { defineConfig, type CircuitConfig } from './config.js';
import { readableError } from './readable-error.js';

/** Names tried, in order, when no `--circuit-config` path is given. */
export const configFileNames = [
  'circuit.config.ts',
  'circuit.config.mts',
  'circuit.config.js',
  'circuit.config.mjs',
] as const;

/** The config file in `cwd`, or undefined when there is none. */
export function findConfigFile(cwd = process.cwd()): string | undefined {
  return configFileNames.map((name) => resolve(cwd, name)).find((path) => existsSync(path));
}

/**
 * The name that Vite gives a folder, because test files get their paths from it. On Windows only the native call
 * replaces short names such as `RUNNER~1`. It also turns a mapped drive into its network path, which Vite avoids,
 * and fails on some virtual drives.
 */
function realFolder(path: string) {
  try {
    const real = realpathSync.native(path);
    if (!real.startsWith('\\\\')) return real;
  } catch {
    // The other call may still work.
  }
  return realpathSync(path);
}

/** The folder that test IDs are relative to: where the config file is, or `cwd` without one. */
export function projectRoot(path?: string, cwd = process.cwd()) {
  const file = path === undefined ? findConfigFile(cwd) : resolve(cwd, path);
  return realFolder(file ? dirname(file) : cwd);
}

/**
 * Loads the config at `path`, or the first of {@link configFileNames} in `cwd`. Returns `{}` when
 * no path is given and none exists. In a CommonJS package Vite bundles the config as CommonJS and
 * `require`s its imports, which is why `circuit-cli/config` has a `default` export condition.
 */
export async function loadProjectConfig(path?: string, cwd = process.cwd()): Promise<ReturnType<typeof defineConfig>> {
  if (path !== undefined && !existsSync(resolve(cwd, path))) throw Error('Missing ' + path);
  const file = path === undefined ? findConfigFile(cwd) : resolve(cwd, path);
  if (!file) return {};
  let loaded;
  try {
    loaded = await loadConfigFromFile({ mode: 'test', command: 'serve' }, file, cwd, 'silent');
  } catch (cause) {
    throw new Error('Could not load ' + file + ': ' + readableError(cause), {
      cause,
    });
  }
  try {
    return defineConfig((loaded?.config ?? {}) as CircuitConfig);
  } catch (cause) {
    throw new Error('Invalid config in ' + file + ':\n' + readableError(cause), { cause });
  }
}
