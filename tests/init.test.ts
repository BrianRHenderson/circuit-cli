import { afterEach, describe, expect, test, vi } from 'vitest';
import { open, readdir, rename, realpath, chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { canAsk, init, starterConfig, type InitOptions } from '../src/commands/init/init.js';
import { editsIn, planInit, setsInclude } from '../src/commands/init/plan.js';
import { editScripts } from '../src/commands/init/package-json.js';
import { renameOver } from '../src/rename-over.js';
import { classifyScript, runsVitest } from '../src/commands/init/vitest-scripts.js';
import { findWorkspace, parsePnpmPackages } from '../src/commands/init/workspace.js';
import { defineConfig } from '../src/config.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename), realpath: vi.fn(fs.realpath) };
});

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
/** Runs init and returns the lines it printed. */
async function initLines(dir: string, options: InitOptions = {}) {
  const lines: string[] = [];
  await init(dir, { ...options, log: (line) => lines.push(line) });
  return lines;
}
const edit = (dir: string, before = 'vitest') => ({ dir, script: 'test', before, after: before + flag });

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
  test.each(['vitest run&echo done', 'vitest run&', 'vitest run\necho done', 'vitest run\r\necho done',
    'vitest run # coverage', 'vitest run "unfinished', 'vitest run "--" file', 'vitest run -- --exclude "**/*.circuit.test.*"'])(
    'leaves unsafe script %s alone even with --yes', async (script) => {
      expect(classifyScript(script, 4).kind).toBe('print');
      const dir = await folder();
      const pkg = JSON.stringify({ scripts: { test: script }, devDependencies: { vitest: '^4' } });
      await write(dir, 'package.json', pkg);
      expect((await initLines(dir, { yes: true })).join('\n')).toContain('was left as it is');
      expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(pkg);
    },
  );
  test.each(['legacy/foo.circuit.test.ts', 'legacy/*.circuit.test.*', '**/*.circuit.test.ts'])(
    'preserves a narrower exclusion %s', (glob) => {
      const script = 'vitest run --exclude="' + glob + '"';
      expect(classifyScript(script, 4)).toEqual({ kind: 'edit', next: script + flag });
      expect(classifyScript(script + flag, 4).kind).toBe('present');
    },
  );
  test.each([
    'vitest run' + flag, "vitest --exclude='**/*.circuit.test.*'", 'vitest --exclude **/*.circuit.test.*',
    'cross-env CI=1 vitest run' + flag, 'CI=1 vitest run' + flag, 'tsc && vitest run' + flag,
    'vitest run' + flag + ' -- --reporter dot',
  ])(
    'leaves %s alone',
    (script) => expect(classifyScript(script, 4)).toEqual({ kind: 'present' }),
  );
  test.each([
    ['other-tool' + flag + ' && vitest run', 'it runs more than one command'],
    ['vitest run && vitest run' + flag, 'it runs more than one command'],
    ['vitest run && eslint .', 'it runs more than one command'],
    ['vitest run; echo done', 'it runs more than one command'],
    ['vitest run | tee out.txt', 'it runs more than one command'],
    ['vitest run > out.txt', 'it runs more than one command'],
    ['CI=1 vitest run', 'it sets environment variables first'],
    ['cross-env CI=1 vitest', 'it starts vitest through another tool'],
    ['dotenv -e .env vitest', 'it starts vitest through another tool'],
    ['dotenv -- vitest', 'it passes arguments after --'],
    ['vitest run -- src/a.test.ts', 'it passes arguments after --'],
  ])('only prints for %s', (script, reason) => {
    expect(classifyScript(script, 4)).toMatchObject({ kind: 'print', reason });
  });
  test('suggests the flag before -- when vitest comes first', () => {
    const suggestion = classifyScript('vitest run -- --reporter dot', 4);
    expect(suggestion.kind === 'print' && suggestion.next && classifyScript(suggestion.next, 4).kind).toBe('present');
    expect(classifyScript('vitest run -- src/a.test.ts', 4)).toEqual({
      kind: 'print',
      reason: 'it passes arguments after --',
      next: 'vitest run' + flag + ' -- src/a.test.ts',
    });
    expect(classifyScript('vitest -t "two  words" -- file', 4)).toMatchObject({ next: 'vitest -t "two  words"' + flag + ' -- file' });
    expect(classifyScript('dotenv -- vitest', 4)).not.toHaveProperty('next');
  });
  test('prints the change for an old or unknown Vitest', () => {
    expect(classifyScript('vitest', 1)).toEqual({ kind: 'print', reason: 'Vitest 1 is older than 2', next: 'vitest' + flag });
    expect(classifyScript('vitest', undefined)).toMatchObject({ kind: 'print', reason: 'the Vitest version is unknown' });
  });
  test.each(['npm run test:unit', 'turbo run test', 'jest', 'node scripts/vitest-report.js'])('ignores %s', (script) => {
    expect(runsVitest(script)).toBe(false);
  });
});

describe('editScripts', () => {
  test.each([
    ['two spaces', '{\n  "name": "a",\n  "scripts": {\n    "test": "vitest"\n  }\n}\n'],
    ['four spaces', '{\n    "name": "a",\n    "scripts": {\n        "test": "vitest"\n    }\n}\n'],
    ['tabs', '{\n\t"name": "a",\n\t"scripts": {\n\t\t"test": "vitest"\n\t}\n}\n'],
    ['CRLF', '{\r\n  "name": "a",\r\n  "scripts": {\r\n    "test": "vitest"\r\n  }\r\n}\r\n'],
    ['no final newline', '{\n  "name": "a",\n  "scripts": {\n    "test": "vitest"\n  }\n}'],
    ['inline arrays', '{\n  "files": ["dist", "README.md"],\n  "scripts": { "test": "vitest", "build": "tsc" }\n}\n'],
    ['a byte-order mark', '\uFEFF{\n  "scripts": {\n    "test": "vitest"\n  }\n}\n'],
  ])('changes only the script with %s', async (_, text) => {
    const dir = await folder();
    await write(dir, 'package.json', text);
    expect((await editScripts(dir, [edit(dir)])).applied).toHaveLength(1);
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(text.replace('"vitest"', JSON.stringify('vitest' + flag)));
  });
  test('skips a script that changed since it was read, and one written twice', async () => {
    const dir = await folder();
    const text = '{"scripts":{"test":"vitest --watch"},"other":{"test":"vitest"}}';
    await write(dir, 'package.json', text);
    const changed = await editScripts(dir, [edit(dir)]);
    expect(changed).toEqual({ applied: [], skipped: [{ edit: edit(dir), reason: 'it changed since init read it', recovery: 'retry' }] });
    await write(dir, 'package.json', '{"scripts":{"test":"vitest"},"other":{"test":"vitest"}}');
    expect((await editScripts(dir, [edit(dir)])).skipped[0]!.reason).toBe('it appears more than once in the file');
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe('{"scripts":{"test":"vitest"},"other":{"test":"vitest"}}');
  });
  test.skipIf(process.platform === 'win32')('keeps a symlinked package.json a link, and keeps the file mode', async () => {
    const dir = await folder();
    await write(dir, 'shared/package.json', '{"scripts":{"test":"vitest"}}');
    await chmod(join(dir, 'shared/package.json'), 0o640);
    await symlink(join(dir, 'shared/package.json'), join(dir, 'package.json'));
    expect((await editScripts(dir, [edit(dir)])).applied).toHaveLength(1);
    expect((await lstat(join(dir, 'package.json'))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(dir, 'shared/package.json'), 'utf8')).toContain(JSON.stringify('vitest' + flag));
    expect((await stat(join(dir, 'shared/package.json'))).mode & 0o777).toBe(0o640);
  });
  test.each(['collision', 'write', 'rename', 'dependency', 'script', 'retarget', 'busy'] as const)(
    'protects the manifest and cleans up owned files on %s', async (failure) => {
      const dir = await folder();
      const file = join(dir, 'package.json');
      const original = '{"scripts":{"test":"vitest"}}';
      const newer = failure === 'script' ? '{"scripts":{"test":"vitest run"}}' : '{"dependencies":{"a":"1"}}';
      await writeFile(file, original);
      const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      let sentinel = '';
      vi.mocked(open).mockImplementationOnce(async (path, flags, mode) => {
        if (failure === 'collision') {
          sentinel = String(path);
          await writeFile(path, 'keep');
        }
        const handle = await fs.open(path, flags, mode);
        if (failure === 'write') vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(Error('full'));
        if (failure === 'dependency' || failure === 'script') await writeFile(file, newer);
        if (failure === 'retarget') vi.mocked(realpath).mockResolvedValueOnce(join(dir, 'other.json'));
        return handle;
      });
      if (failure === 'rename') vi.mocked(rename).mockRejectedValueOnce(Error('denied'));
      if (failure === 'busy') vi.mocked(rename).mockImplementationOnce(async () => {
        await writeFile(file, newer);
        throw Object.assign(Error('busy'), { code: 'EBUSY' });
      });
      const result = await editScripts(dir, [edit(dir)]);
      expect(result.applied).toEqual([]);
      expect(result.skipped[0]?.reason).toBeTruthy();
      expect(result.skipped[0]?.recovery).toBe(['collision', 'write', 'rename'].includes(failure) ? 'check-file' : 'retry');
      expect(await readFile(file, 'utf8')).toBe(['dependency', 'script', 'busy'].includes(failure) ? newer : original);
      if (sentinel) expect(await readFile(sentinel, 'utf8')).toBe('keep');
      expect(await readdir(dir)).toHaveLength(sentinel ? 2 : 1);
    },
  );
  test('returns a failure instead of throwing, and leaves no temporary file', async () => {
    const dir = await folder();
    await mkdir(join(dir, 'package.json'));
    const result = await editScripts(dir, [edit(dir)]);
    expect(result.applied).toEqual([]);
    expect(result.skipped[0]!.reason).toMatch(/^writing package\.json failed: /);
  });
});

describe('renameOver', () => {
  test('retries a transient busy error when the manifest is unchanged', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'vitest' } });
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(Error('busy'), { code: 'EBUSY' }));
    expect((await editScripts(dir, [edit(dir)])).applied).toHaveLength(1);
    expect(await readdir(dir)).toEqual(['package.json']);
  });
  test('renames, and fails at once on errors other than a busy file', async () => {
    const dir = await folder();
    await write(dir, 'a', 'new');
    await expect(renameOver(join(dir, 'missing'), join(dir, 'b'))).rejects.toMatchObject({ code: 'ENOENT' });
    await renameOver(join(dir, 'a'), join(dir, 'b'));
    expect(await readFile(join(dir, 'b'), 'utf8')).toBe('new');
  });
});

describe('canAsk', () => {
  test.each([
    [{ stdin: true, stdout: true }, undefined, true],
    [{ stdin: true, stdout: true }, '', true],
    [{ stdin: true, stdout: true }, 'false', true],
    [{ stdin: true, stdout: true }, '0', true],
    [{ stdin: true, stdout: true }, 'true', false],
    [{ stdin: true, stdout: true }, '1', false],
    [{ stdin: true, stdout: false }, undefined, false],
    [{ stdin: false, stdout: true }, undefined, false],
  ])('%o with CI=%s asks: %s', (terminal, ci, expected) => {
    expect(canAsk(terminal, ci)).toBe(expected);
  });
});

describe('setsInclude', () => {
  test.each([
    ["export default defineConfig({ include: ['x'] })", true],
    ["export default defineConfig({\n  include : ['x'],\n})", true],
    ["export default defineConfig({\n  // include: ['x'],\n})", false],
    ["export default defineConfig({ exclude: ['x'] })", false],
  ])('%s: %s', (text, expected) => expect(setsInclude(text)).toBe(expected));
});

describe('findWorkspace', () => {
  test('reads pnpm-workspace.yaml, with negations and comments', async () => {
    expect(parsePnpmPackages("packages:\n  # apps\n  - 'apps/*'\n  - \"packages/*\"\n  - '!packages/old'\ncatalog:\n  vitest: ^4\n")).toEqual([
      'apps/*',
      'packages/*',
      '!packages/old',
    ]);
    expect(parsePnpmPackages('packages: [a, b]\n')).toEqual(['a', 'b']);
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
  test('reads a block list at the same indent as its key', () => {
    expect(parsePnpmPackages("packages:\n- 'apps/*'\n- libs/*\nonlyBuiltDependencies:\n - esbuild\n")).toEqual(['apps/*', 'libs/*']);
  });
  test('reads a one-line flow list, and a settings-only file as no packages', () => {
    expect(parsePnpmPackages("packages: ['apps/*', libs/*]\n")).toEqual(['apps/*', 'libs/*']);
    expect(parsePnpmPackages('catalog:\n  vitest: ^4\n')).toEqual([]);
    expect(parsePnpmPackages('packages: *anchor\n')).toBeUndefined();
  });
  test('an unreadable declaration above a standalone project does not claim it', async () => {
    const dir = await folder();
    await write(dir, 'pnpm-workspace.yaml', 'packages: {a: b}\n');
    await write(dir, 'apps/web/package.json', { name: 'web' });
    expect(await findWorkspace(join(dir, 'apps/web'))).toBeUndefined();
    expect(await findWorkspace(dir)).toEqual({ root: dir });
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
    const lines = await initLines(dir, { ask: async (q) => (questions.push(q), false) });
    expect(questions).toEqual(['Add --exclude to 1 script? [Y/n] ']);
    expect(lines).toContain('    after:  vitest run' + flag);
    expect(lines.at(-1)).toBe('Left package.json unchanged.');
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(before);
  });
  test('says when Vitest is installed but no script runs it', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'node test.js' }, devDependencies: { vitest: '^4.0.0' } });
    expect(await initLines(dir)).toContain('package.json has Vitest but no script runs it. Run vitest with' + flag + '.');
  });
  test('leaves a project without Vitest alone', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'jest' } });
    expect(await initLines(dir)).toEqual(['Created circuit.config.ts', 'Tip: add .circuit/ to .gitignore. Circuit saves evidence there.']);
  });
  test('at a workspace root, checks every package with one question', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'], scripts: { test: 'turbo run test' }, devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'packages/a/package.json', { scripts: { test: 'vitest run', 'test:watch': 'vitest' } });
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest run && tsc' } });
    await write(dir, 'packages/b/vitest.config.ts', 'export default {};\n');
    await write(dir, 'packages/c/package.json', { scripts: { build: 'tsc' } });
    const questions: string[] = [];
    const lines = await initLines(dir, { ask: async (q) => (questions.push(q), true) });
    expect(lines).toContain('Workspace with 3 packages: Circuit runs from here and finds *.circuit.test.* files in every package.');
    expect(questions).toEqual(['Add --exclude to 2 scripts? [Y/n] ']);
    expect(lines).toContain(
      'packages/b/package.json scripts.test was left as it is, because it runs more than one command. Add' + flag.slice(0) + ' to its vitest command.',
    );
    expect(lines).toContain(
      "packages/b/vitest.config.ts won't apply to Circuit tests run from the workspace root. List the packages in the root Vitest config's test.projects, or run circuit init inside that package.",
    );
    expect(lines.some((line) => line.includes('no script runs it'))).toBe(false);
    expect(lines).toContain("Add circuit-cli to the root package.json's devDependencies, so circuit can run from here.");
    const a = JSON.parse(await readFile(join(dir, 'packages/a/package.json'), 'utf8'));
    expect(a.scripts).toEqual({ test: 'vitest run' + flag, 'test:watch': 'vitest' + flag });
  });
  test('says nothing about package configs when the root Vitest config lists projects', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'], devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'vitest.config.ts', "export default { test: { projects: ['packages/*'] } };\n");
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest run' } });
    await write(dir, 'packages/b/vitest.config.ts', 'export default {};\n');
    const lines = await initLines(dir, { ask: async () => true });
    expect(lines.some((line) => line.includes("won't apply to Circuit tests"))).toBe(false);
  });
  test('ignores a commented projects list and still warns about packages it leaves out', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'], devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'vitest.config.ts', "// projects: ['packages/*']\nexport default {};\n");
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest run' } });
    await write(dir, 'packages/b/vitest.config.ts', 'export default {};\n');
    expect((await initLines(dir, { ask: async () => true })).some((line) => line.includes("won't apply to Circuit tests"))).toBe(true);
    await write(dir, 'vitest.config.ts', "export default { test: { projects: ['packages/a'] } };\n");
    await write(dir, 'packages/a/package.json', { scripts: { test: 'vitest run' } });
    const lines = await initLines(dir, { ask: async () => true });
    expect(lines.some((line) => line.includes('packages/b/vitest.config.ts'))).toBe(true);
  });
  test('keeps a projects glob when an include glob follows it', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'], devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'vitest.config.ts', "export default { test: { projects: ['packages/*'], include: ['**/*.circuit.ts'] } };\n");
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest run' } });
    await write(dir, 'packages/b/vitest.config.ts', 'export default {};\n');
    const lines = await initLines(dir, { ask: async () => true });
    expect(lines.some((line) => line.includes("won't apply to Circuit tests"))).toBe(false);
  });
  test('does not treat a package as listed when only a longer name is', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'], devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'vitest.config.ts', "export default { test: { projects: ['packages/bc'] } };\n");
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest run' } });
    await write(dir, 'packages/b/vitest.config.ts', 'export default {};\n');
    await write(dir, 'packages/bc/package.json', { scripts: { test: 'vitest run' } });
    const lines = await initLines(dir, { ask: async () => true });
    expect(lines.some((line) => line.includes('packages/b/vitest.config.ts'))).toBe(true);
  });
  test('inside a workspace package, covers that package only', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'] });
    await write(dir, 'packages/a/package.json', { scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } });
    const lines = await initLines(join(dir, 'packages/a'), { yes: true });
    expect(lines).toContain(
      'This package is in the workspace at ../... Circuit is set up for this package only. Run circuit init at the workspace root to cover every package.',
    );
    expect(lines).toContain('Updated 1 script.');
    expect(JSON.parse(await readFile(join(dir, 'packages/b/package.json'), 'utf8')).scripts.test).toBe('vitest');
  });
  test('an existing config of another extension is kept, with a hint when it sets no include', async () => {
    const dir = await folder();
    await write(dir, 'circuit.config.mjs', 'export default { trials: 3 };\n');
    expect(await initLines(dir)).toEqual([
      'circuit.config.mjs already exists, so it was left as it is.',
      "It sets no include, so circuit test runs every test file. Add include: ['**/*.circuit.test.{ts,mts,cts,js,mjs,cjs}'].",
      'Tip: add .circuit/ to .gitignore. Circuit saves evidence there.',
    ]);
    expect(existsSync(join(dir, 'circuit.config.ts'))).toBe(false);
  });
  test.each(['"test":"vitest","test":"vitest"', '"test":"vit\\u0065st"'])('shows a manual replacement for %s', async (script) => {
    const dir = await folder();
    await write(dir, 'package.json', '{"scripts":{' + script + '},"devDependencies":{"vitest":"^4"}}');
    const lines = await initLines(dir, { yes: true });
    expect(lines.join('\n')).toContain('Review scripts.test and change it manually to: vitest' + flag);
  });
  test('a script changed while init waits is reported, not overwritten', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } });
    const lines = await initLines(dir, {
      ask: async () => {
        await write(dir, 'package.json', { scripts: { test: 'vitest --watch' }, devDependencies: { vitest: '^4.0.0' } });
        return true;
      },
    });
    expect(lines).toContain('package.json scripts.test was not changed, because it changed since init read it. Run circuit init again.');
    expect(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).scripts.test).toBe('vitest --watch');
  });
  test('a failure in one workspace package leaves the others updated', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { workspaces: ['packages/*'], devDependencies: { vitest: '^4.0.0' } });
    await write(dir, 'packages/a/package.json', { scripts: { test: 'vitest' } });
    await write(dir, 'packages/b/package.json', { scripts: { test: 'vitest' } });
    const lines = await initLines(dir, {
      ask: async () => {
        await rm(join(dir, 'packages/b/package.json'));
        await mkdir(join(dir, 'packages/b/package.json'));
        return true;
      },
    });
    expect(lines).toContain('Updated 1 script.');
    const skipped = lines.find((line) => line.startsWith('packages/b/package.json scripts.test was not changed, because'));
    expect(skipped).toContain('Check the file and its permissions or add' + flag);
    expect(skipped).not.toContain('vitest' + flag);
    expect(JSON.parse(await readFile(join(dir, 'packages/a/package.json'), 'utf8')).scripts.test).toBe('vitest' + flag);
  });
  test('planInit writes nothing', async () => {
    const dir = await folder();
    await write(dir, 'package.json', { scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } });
    const plan = await planInit(dir);
    expect(editsIn(plan).map((e) => e.after)).toEqual(['vitest' + flag]);
    expect(existsSync(join(dir, 'circuit.config.ts'))).toBe(false);
  });
});
