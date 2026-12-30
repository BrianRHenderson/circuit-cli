import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const { version } = JSON.parse(read('package.json')) as { version: string };

// The docs site reads the version from package.json, but this example is hand-written, so a release has to bump it.
test('the execution-records docs example shows the current version', () => {
  expect(read('docs/guide/execution-records.md')).toContain(`"framework": "${version}"`);
});

test.each(['README.md', 'docs/guide/quickstart.md', 'docs/guide/compatibility.md'])(
  '%s names no release candidate but the current one',
  (path) => {
    const named = read(path).match(/\d+\.\d+\.\d+-rc\.\d+/g) ?? [];
    expect(named.filter((candidate) => candidate !== version)).toEqual([]);
  },
);
