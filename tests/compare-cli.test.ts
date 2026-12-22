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
    const duplicate = { id: 'same', name: 'case', verdict: 'pass' };
    await writeFile(right, JSON.stringify({ ...report, cases: [duplicate, duplicate] }));
    const invalid = spawnSync(process.execPath, [cli, 'compare', left, right], { cwd: dir, encoding: 'utf8' });
    expect(invalid.stderr).toContain(`${right}: Duplicate case ID: same`);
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

describe('compare CLI output', () => {
  it('prints raw and comparable-case agent changes and separates input from fixture changes', async () => {
    const { dir, cli } = sandbox;
    const kase = (id: string, passed: number, fixtureHash: string | null) => ({
      id, name: id, idSource: 'stable', verdict: passed ? 'pass' : 'fail',
      report: { planned: 1, passed, errors: 0, fixtureHash, metrics: { median: null }, trials: [{ trial: 1, verdict: passed ? 'pass' : 'fail', attempts: [{
        artifacts: [`${id}.json`], findings: [], records: [{ input: 'same', metrics: { durationMs: 1 },
          provenance: { adapter: 'agent', agentHash: null, requestedModel: null, modelVersion: null, redacted: false } }] }] }] },
    });
    const write = (name: string, cases: unknown[]) => writeFile(join(dir, name), JSON.stringify({ version: 1, cases, errors: [], exitCode: 0 }));
    await write('l.json', [kase('a', 1, null), kase('b', 0, null), kase('f', 1, 'x')]);
    await write('r.json', [kase('a', 1, null), kase('c', 1, null), kase('f', 1, 'y')]);
    const terminal = spawnSync(process.execPath, [cli, 'compare', 'l.json', 'r.json'], { cwd: dir, encoding: 'utf8' });
    expect(terminal.status).toBe(0);
    expect(terminal.stdout).toContain('raw change 33.33 percentage points');
    expect(terminal.stdout).toContain('shared comparable cases: 1, mean case pass rate left 100.00%, right 100.00%; change 0.00 percentage points');
    expect(terminal.stdout).toContain('added 1, removed 1, excluded 1');
    expect(terminal.stdout).toMatch(/f \(f\): changed inputs\n.*\n.*\n  changed test conditions\n    agent input: unchanged\n    fixture: changed/);
    expect(terminal.stdout).toContain('raw pass rate change (not comparable): 0.00 percentage points');
    expect(terminal.stdout).toContain('right trial 1 (pass): f.json');
    const json = JSON.parse(spawnSync(process.execPath, [cli, 'compare', 'l.json', 'r.json', '--reporter', 'json'], { cwd: dir, encoding: 'utf8' }).stdout);
    expect(json.agents[0]).toMatchObject({ id: 'agent', passRateChangePoints: 0, comparable: { cases: 1, addedCases: 1, removedCases: 1, excludedCases: 1 } });
  }, 15000);
});
