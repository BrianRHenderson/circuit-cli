import { expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCliSandbox } from './support/cli-sandbox.js';

test('a process that a test starts gets no settings, but the test itself does', { timeout: 60000 }, () => {
  const { dir, cli, remove } = createCliSandbox('circuit-settings-');
  try {
    writeFileSync(
      join(dir, 'circuit.config.ts'),
      "export default { trials: 2, redaction: { secrets: ['hidden-value'] } };",
    );
    writeFileSync(
      join(dir, 'child.test.js'),
      `import { test } from './dist/index.js';
      import { expect } from 'vitest';
      import { spawnSync } from 'node:child_process';
      test('child', ({ trial }) => {
        const env = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(process.env))'], { encoding: 'utf8' }).stdout;
        expect(JSON.parse(env)).toHaveProperty('VITEST');
        expect(env.includes('hidden-value')).toBe(false);
        expect(Object.keys(JSON.parse(env)).filter((name) => name.startsWith('CIRCUIT'))).toEqual([]);
      });`,
    );
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CIRCUIT')));
    const result = spawnSync(process.execPath, [cli, 'test', 'child.test.js', '--reporter', 'json'], {
      cwd: dir,
      encoding: 'utf8',
      env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    // The config's trials reached the worker.
    expect(JSON.parse(result.stdout).cases[0].report.trials).toHaveLength(2);
  } finally {
    remove();
  }
});
