import { defineConfig } from 'vitest/config';

// A workspace root that gives each package its own Vitest config.
export default defineConfig({ test: { projects: ['packages/*'] } });
