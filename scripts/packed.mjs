// What the checks of the npm package share. Each runs outside this repository, against one packed tarball.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The npm that runs this, or the one that comes with this Node when another tool does, such as `pnpm test:package`.
// Users install with npm, and its own entry point starts without a shell on every system.
const beside = dirname(process.execPath);
export const npm = [
  process.env.npm_execpath,
  join(beside, 'node_modules/npm/bin/npm-cli.js'),
  join(beside, '../lib/node_modules/npm/bin/npm-cli.js'),
].find((path) => path?.endsWith('npm-cli.js') && existsSync(path));
if (!npm) throw new Error('No npm found next to this Node. Run this check with npm run test:package.');
export const npx = join(dirname(npm), 'npx-cli.js');
export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const { name: packageName } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

// Nothing here may reach a provider, so a key on this computer must not make a difference.
export const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.endsWith('_API_KEY')));

export function spawnNode(entry, args, cwd, expected = 0, extra = {}) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...env, CI: 'true', NO_COLOR: '1', ...extra },
  });
  if (result.error || result.status !== expected)
    throw new Error(
      `${entry} ${args.join(' ')}: expected exit ${expected}, got ${result.status}\n${result.stdout}\n${result.stderr}`,
      { cause: result.error },
    );
  return result;
}

export function run(entry, args, cwd, expected, extra) {
  const { stdout, stderr } = spawnNode(entry, args, cwd, expected, extra);
  return `${stdout}\n${stderr}`;
}

// Machine reports go to stdout. Messages such as "Saved baseline" go to stderr.
export const parseStdout = (result) => JSON.parse(result.stdout);

export const install = (cwd, ...packages) =>
  run(
    npm,
    [
      'install',
      '--save-dev',
      '--no-audit',
      '--no-fund',
      '--package-lock',
      '--fetch-retries=0',
      '--fetch-timeout=10000',
      ...packages,
    ],
    cwd,
  );

/** Calls `use` with a new temporary folder, and removes it afterward. */
export async function withFolder(name, use) {
  // Keep Vitest's working directory consistent with Node's resolved module paths
  // when Windows TEMP uses different casing or a short (8.3) path.
  const temp = await realpath(tmpdir());
  // npm interprets '#' in a local package path as a URL fragment on Windows.
  const dir = await mkdtemp(join(temp.includes('#') ? root : temp, `.circuit ${name}-`));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}
