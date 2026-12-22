import { expect, test } from 'vitest';
import { join, resolve } from 'node:path';
import { configHash } from '../src/config-hash.js';
import { resolveConfig, type CircuitConfig } from '../src/config.js';
import { projectRoot } from '../src/config-file.js';
import { stableId } from '../src/identity.js';

test('a test ID depends on the file below the root, not on where the command runs', () => {
  const root = resolve('somewhere');
  const at = (folder: string) => ({ project: '', file: join(folder, 'tests', 'a.test.ts'), suites: [], name: 'a' });
  expect(stableId(at(root), undefined, root)).toBe(stableId(at(process.cwd())));
  expect(stableId(at(root), undefined, root)).not.toBe(stableId(at(root), undefined, join(root, 'tests')));
});

test('the root is the config folder, or the working directory without a config', () => {
  const repo = process.cwd();
  expect(projectRoot('tests/run-budget-fixtures/config.ts', repo)).toBe(join(repo, 'tests', 'run-budget-fixtures'));
  expect(projectRoot(undefined, join(repo, 'src'))).toBe(join(repo, 'src'));
});

test('the config hash covers only settings that change a measurement', () => {
  const hash = (config: CircuitConfig) => configHash(resolveConfig(config));
  const base = hash({});
  const same: CircuitConfig[] = [
    { reporters: ['json'] },
    { directory: 'elsewhere' },
    { artifacts: 'always' },
    { include: ['a'] },
    { exclude: ['a'] },
    { fileConcurrency: 1 },
    { state: { ignore: ['a.b'] } },
    { baselineChecks: { minSamples: 1, maxCostIncrease: 1 } },
    { allowLive: false },
    { redaction: { secrets: ['s3cret'] } },
    { strictScripts: false },
  ];
  for (const config of same) expect(hash(config), JSON.stringify(config)).toBe(base);
  const different: CircuitConfig[] = [
    { mode: 'live' },
    { trials: 2 },
    { minPassRate: 0.5 },
    { timeout: 1 },
    { trialTimeout: 1 },
    { retries: 1 },
    { concurrency: 2 },
    { strictScripts: true },
    { evaluation: false },
    { budget: { modelCalls: 1 } },
    { testBudget: { modelCalls: 1 } },
    { runBudget: { modelCalls: 1 } },
    { redaction: { keys: ['email'] } },
  ];
  const hashes = different.map(hash);
  expect(new Set([base, ...hashes]).size).toBe(different.length + 1);
});
