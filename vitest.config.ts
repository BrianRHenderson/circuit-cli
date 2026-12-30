import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = fileURLToPath(new URL('./src/', import.meta.url));

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'examples/**/*.test.ts'],
    globalSetup: './tests/support/cli-build-dir.ts',
    // Many tests start the CLI, which starts workers of its own. With one worker for each of 16 cores, those
    // tests ran into their time limits. More than 6 isn't faster either.
    maxWorkers: Math.min(6, Math.max(1, availableParallelism() - 1)),
  },
  resolve: {
    // Examples import 'circuit-cli' as users do; in this repo that is the source.
    alias: [
      { find: /^circuit-cli$/, replacement: src + 'index.ts' },
      { find: /^circuit-cli\/(.*)$/, replacement: src + '$1.ts' },
    ],
  },
});
