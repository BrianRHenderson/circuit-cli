import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Keeps Circuit files out of plain vitest runs; Circuit drops this exclude for its own runs.
export default defineConfig({
  resolve: { alias: { '#owner': fileURLToPath(new URL('./owner.ts', import.meta.url)) } },
  test: {
    name: 'b',
    include: ['**/*.case.ts'],
    exclude: ['**/*.circuit.test.*', '**/*.circuit.case.ts'],
    env: { PACKAGE: 'b' },
    setupFiles: ['./setup.ts'],
  },
});
