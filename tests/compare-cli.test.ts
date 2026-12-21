import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

let sandbox: CliSandbox;
beforeAll(() => { sandbox = createCliSandbox('circuit-compare-'); }, 60000);
afterAll(() => sandbox?.remove());
describe('compare CLI', () => {
  it('compares reports without loading a broken project config and rejects incompatible versions', async () => {
    const { dir, cli } = sandbox;
    const report = { version: 1, cases: [], errors: [], exitCode: 0 };
    const left = join(dir, 'left.json'), right = join(dir, 'right.json');
    await writeFile(left, JSON.stringify(report));
    await writeFile(right, JSON.stringify(report));
    await writeFile(join(dir, 'circuit.config.ts'), 'throw new Error("configuration was loaded")');
    const output = execFileSync(process.execPath, [cli, 'compare', left, right, '--reporter', 'json'], { cwd: dir, encoding: 'utf8' });
    expect(JSON.parse(output)).toMatchObject({ version: 1, cases: [] });
    await writeFile(right, JSON.stringify({ ...report, version: 2 }));
    expect(() => execFileSync(process.execPath, [cli, 'compare', left, right], { cwd: dir, encoding: 'utf8', stdio: 'pipe' })).toThrow(/incompatible report version/);
  });
});

