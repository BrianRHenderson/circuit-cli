import { createRequire } from 'node:module';
export const manifest = createRequire(import.meta.url)('../package.json') as {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
};
