import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { name: 'a', include: ['**/*.case.ts'], env: { PACKAGE: 'a' } } });
