import { defineConfig } from 'vitest/config';

// Keeps Circuit files out of plain vitest runs; Circuit drops this exclude for its own runs.
export default defineConfig({
  test: {
    name: 'b',
    include: ['**/*.case.ts'],
    exclude: ['**/*.circuit.test.*', '**/*.circuit.case.ts'],
    env: { PACKAGE: 'b' },
  },
});
