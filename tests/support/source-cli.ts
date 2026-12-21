import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');

/** Node arguments for running the CLI from source without building a sandbox. */
export function sourceCliArgs(...args: string[]) {
  return [
    '--no-warnings',
    '--experimental-loader',
    pathToFileURL(join(root, 'tests/replay-loader.mjs')).href,
    join(root, 'src/cli.ts'),
    ...args,
  ];
}
