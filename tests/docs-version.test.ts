import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// The docs site reads the version from package.json, but this example is hand-written, so a release has to bump it.
test('the execution-records docs example shows the current version', () => {
  const { version } = JSON.parse(read('package.json')) as { version: string };
  expect(read('docs/guide/execution-records.md')).toContain(`"framework": "${version}"`);
});
