import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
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
  it('shows usage and identifies invalid options', () => {
    const invoke = (...args: string[]) => spawnSync(process.execPath, [sandbox.cli, ...args], {
      cwd: sandbox.dir, encoding: 'utf8',
    });
    const help = invoke('compare', '--help');
    expect(help.stdout).toContain('[--reporter terminal|json]');
    expect(invoke('help', 'compare').stdout).toBe(help.stdout);
    expect(invoke('--help').stdout).toContain('compare <left> <right> [--reporter terminal|json]');
    for (const [args, message] of [
      [['--report'], 'Unknown option --report'],
      [['--reporter'], 'Missing value for --reporter'],
      [['--reporter', 'xml'], 'Use --reporter terminal or json'],
    ] as const) {
      const result = invoke('compare', 'left', 'right', ...args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(message);
    }
  }, 20000);

  it('names malformed or invalid reports and prints a terminal comparison', async () => {
    const { dir, cli } = sandbox;
    const compare = () => spawnSync(process.execPath, [cli, 'compare', 'a.json', 'b.json'], {
      cwd: dir, encoding: 'utf8',
    });
    const report = JSON.stringify({ version: 1, errors: [], exitCode: 0,
      cases: [{ id: 'a', name: 'Example', verdict: 'pass' }] });
    await writeFile(join(dir, 'a.json'), report);
    await writeFile(join(dir, 'b.json'), '{');
    expect(compare().stderr).toContain('b.json: malformed JSON');
    await writeFile(join(dir, 'b.json'), '{"version":1}');
    expect(compare().stderr).toContain('b.json: invalid Circuit JSON test report');
    await writeFile(join(dir, 'b.json'), report);
    const result = compare();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Example (a): uncertain identity');
    expect(result.stdout).toContain('Agents:');
  }, 15000);
});
