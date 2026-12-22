import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = fileURLToPath(new URL('./src/', import.meta.url));

export default defineConfig({
  test: { globalSetup: './tests/support/cli-build-dir.ts' },
  resolve: {
    // Examples import 'circuit-cli' as users do; in this repo that is the source.
    alias: [
      { find: /^circuit-cli$/, replacement: src + 'index.ts' },
      { find: /^circuit-cli\/(.*)$/, replacement: src + '$1.ts' },
    ],
  },
});
