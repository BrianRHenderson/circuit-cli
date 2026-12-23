import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '#owner': fileURLToPath(new URL('./owner.ts', import.meta.url)) } },
  test: { name: 'a', include: ['**/*.case.ts'], env: { PACKAGE: 'a' }, setupFiles: ['./setup.ts'] },
});
