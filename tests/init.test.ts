import { afterEach, describe, expect, test } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init, starterConfig } from '../src/init.js';
import { applyEdits, classifyScript } from '../src/vitest-scripts.js';
import { findWorkspace, parsePnpmPackages } from '../src/workspace.js';
import { defineConfig } from '../src/config.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function folder() {
  const dir = await mkdtemp(join(tmpdir(), 'circuit-init-'));
  dirs.push(dir);
  return dir;
}
async function write(dir: string, file: string, content: unknown) {
  await mkdir(join(dir, file, '..'), { recursive: true });
  await writeFile(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
}
const flag = ' --exclude "**/*.circuit.test.*"';

describe('starter config', () => {
  test('includes Circuit test files and hints at fileConcurrency', () => {
    expect(starterConfig).toContain("include: ['**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}']");
    expect(starterConfig).toContain('// fileConcurrency: 1,');
    expect(() => defineConfig({ include: ['**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}'], artifacts: 'on-failure' })).not.toThrow();
  });
});

describe('classifyScript', () => {
  test.each([
    ['vitest', 'vitest' + flag],
    ['vitest run', 'vitest run' + flag],
    ['vitest --run --coverage ', 'vitest --run --coverage' + flag],
    ['npx vitest run', 'npx vitest run' + flag],
    ['pnpm vitest', 'pnpm vitest' + flag],
    ['pnpm exec vitest', 'pnpm exec vitest' + flag],
    ['yarn vitest', 'yarn vitest' + flag],
    ['bunx vitest', 'bunx vitest' + flag],
    ['bun x vitest', 'bun x vitest' + flag],
    ['vitest run --exclude "e2e/**"', 'vitest run --exclude "e2e/**"' + flag],
  ])('edits %s', (script, next) => {
    expect(classifyScript(script, 3)).toEqual({ kind: 'edit', next });
  });
  test.each(['vitest run --exclude "**/*.circuit.test.*"', "vitest --exclude='**/*.circuit.test.ts'"])(
    'leaves %s alone',
    (script) => expect(classifyScript(script, 4)).toEqual({ kind: 'present' }),
  );
  test.each([
    ['vitest run && eslint .', 'it runs more than one command'],
    ['vitest run; echo done', 'it runs more than one command'],
    ['vitest run | tee out.txt', 'it runs more than one command'],
    ['vitest run > out.txt', 'it runs more than one command'],
    ['CI=1 vitest run', 'it sets environment variables first'],
    ['cross-env CI=1 vitest', 'it starts vitest through another tool'],
    ['dotenv -- vitest', 'it starts vitest through another tool'],
  ])('only prints for %s', (script, reason) => {
    expect(classifyScript(script, 4)).toMatchObject({ kind: 'print', reason });
  });
  test('prints the change for an old or unknown Vitest', () => {
    expect(classifyScript('vitest', 1)).toEqual({ kind: 'print', reason: 'Vitest 1 is older than 2', next: 'vitest' + flag });
    expect(classifyScript('vitest', undefined)).toMatchObject({ kind: 'print', reason: 'the Vitest version is unknown' });
  });
  test.each(['npm run test:unit', 'turbo run test', 'jest', 'node scripts/vitest-report.js'])('ignores %s', (script) => {
    expect(classifyScript(script, 4)).toEqual({ kind: 'none' });
  });
});

describe('applyEdits', () => {
  test.each([
    ['two spaces', '{\n  "name": "a",\n  "scripts": {\n    "test": "vitest"\n  }\n}\n'],
    ['four spaces', '{\n    "name": "a",\n    "scripts": {\n        "test": "vitest"\n    }\n}\n'],
    ['tabs', '{\n\t"name": "a",\n\t"scripts": {\n\t\t"test": "vitest"\n\t}\n}\n'],
    ['CRLF', '{\r\n  "name": "a",\r\n  "scripts": {\r\n    "test": "vitest"\r\n  }\r\n}\r\n'],
    ['no final newline', '{\n  "name": "a",\n  "scripts": {\n    "test": "vitest"\n  }\n}'],
  ])('keeps %s', async (_, text) => {
    const dir = await folder();
    await write(dir, 'package.json', text);
    await applyEdits([{ dir, script: 'test', before: 'vitest', action: { kind: 'edit', next: 'vitest' + flag } }]);
    const expected = text.replace('"vitest"', JSON.stringify('vitest' + flag));
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(expected);
  });
});

describe('findWorkspace', () => {
  test('reads pnpm-workspace.yaml, with negations and comments', async () => {
    expect(parsePnpmPackages("packages:\n  # apps\n  - 'apps/*'\n  - \"packages/*\"\n  - '!packages/old'\ncatalog:\n  vitest: ^4\n")).toEqual([
      'apps/*',
      'packages/*',
      '!packages/old',
    ]);
    expect(parsePnpmPackages('packages: [a, b]\n')).toBeUndefined();
    const dir = await folder();
    await write(dir, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n  - '!packages/old'\n");
    for (const name of ['a', 'b', 'old']) await write(dir, 'packages/' + name + '/package.json', { name });
    expect((await findWorkspace(dir))?.packages).toEqual([join(dir, 'packages/a'), join(dir, 'packages/b')]);
  });
  test('reads the Yarn object form and finds the root from inside a package', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: { packages: ['libs/*'] } });
    await write(dir, 'libs/core/package.json', { name: 'core' });
    expect(await findWorkspace(join(dir, 'libs/core'))).toEqual({ root: dir, packages: [join(dir, 'libs/core')] });
  });
  test('ignores a folder above that does not list this package', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'] });
    await write(dir, 'other/app/package.json', { name: 'app' });
    expect(await findWorkspace(join(dir, 'other/app'))).toBeUndefined();
  });
  test('returns no package list for a declaration it cannot read', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: 'packages/*' });
    expect(await findWorkspace(dir)).toEqual({ root: dir });
  });
});

describe('init', () => {
  test('asks before editing, and a no leaves package.json alone', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'vitest run' }, devDependencies: { vitest: '^4.0.0' } });
    const before = await readFile(join(dir, 'package.json'), 'utf8');
    const questions: string[] = [];
    const lines = await init(dir, { ask: async (q) => (questions.push(q), false) });
    expect(questions).toEqual(['Add --exclude to 1 script? [Y/n] ']);
    expect(lines).toContain('    after:  vitest run' + flag);
    expect(lines.at(-1)).toBe('Left package.json unchanged.');
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(before);
  });
  test('says when Vitest is installed but no script runs it', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'node test.js' }, devDependencies: { vitest: '^4.0.0' } });
    expect(await init(dir)).toContain('package.json has Vitest but no script runs it. Run vitest with' + flag + '.');
  });
  test('leaves a project without Vitest alone', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'jest' } });
    expect(await init(dir)).toEqual(['Created circuit.config.ts', 'Tip: add .circuit/ to .gitignore. Circuit saves evidence there.']);
  });
  test('at a workspace root, checks every package with one question', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'], scripts: { test: 'turbo run test' }, devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'packages/a/package.json', { scripts: { test: 'vitest run', 'test:watch': 'vitest' } });
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest run && tsc' } });
    await write(dir, 'packages/b/vitest.config.ts', 'export default {};\n');
    await write(dir, 'packages/c/package.json', { scripts: { build: 'tsc' } });
    const questions: string[] = [];
    const lines = await init(dir, { ask: async (q) => (questions.push(q), true) });
    expect(lines).toContain('Workspace with 3 packages: Circuit runs from here and finds *.circuit.test.* files in every package.');
    expect(questions).toEqual(['Add --exclude to 2 scripts? [Y/n] ']);
    expect(lines).toContain(
      'packages/b/package.json scripts.test was left as it is, because it runs more than one command. Add' + flag.slice(0) + ' to its vitest command.',
    );
    expect(lines).toContain(
      "packages/b/vitest.config.ts won't apply to Circuit tests, since Circuit runs from the workspace root. Use a root Vitest projects config, or run circuit init inside that package.",
    );
    expect(lines.some((line) => line.includes('no script runs it'))).toBe(false);
    expect(lines).toContain("Add circuit-cli to the root package.json's devDependencies, so circuit can run from here.");
    const a = JSON.parse(await readFile(join(dir, 'packages/a/package.json'), 'utf8'));
    expect(a.scripts).toEqual({ test: 'vitest run' + flag, 'test:watch': 'vitest' + flag });
  });
  test('inside a workspace package, covers that package only', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'] });
    await write(dir, 'packages/a/package.json', { scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } });
    const lines = await init(join(dir, 'packages/a'), { yes: true });
    expect(lines).toContain(
      'This package is in the workspace at ../... Circuit is set up for this package only. Run circuit init at the workspace root to cover every package.',
    );
    expect(lines).toContain('Updated 1 script.');
    expect(JSON.parse(await readFile(join(dir, 'packages/b/package.json'), 'utf8')).scripts.test).toBe('vitest');
  });
});
