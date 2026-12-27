// Rehearses what a user does with a release, with the tarball that is given as its argument: a first project from
// the quickstart, an upgrade from each version below, and a workspace with two packages.
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { install, packageName, root, run, spawnNode, withFolder } from './packed.mjs';

const tarball = process.argv[2];
const cli = (dir) => join(dir, 'node_modules', packageName, 'dist', 'cli.js');

async function write(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

/** The bytes of every file below `dir`, by path. */
async function contents(dir) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  const paths = files.map((entry) => join(entry.parentPath, entry.name)).sort();
  return Promise.all(paths.map(async (path) => [path, await readFile(path, 'base64')]));
}

/** The code of the quickstart, so that the page itself is what gets tried. */
async function quickstart(dir) {
  const page = await readFile(join(root, 'docs/guide/quickstart.md'), 'utf8');
  const files = Object.fromEntries(
    Array.from(page.matchAll(/^```ts \[((?:tests\/|circuit\.config).*?)\]\r?\n(.*?)^```/gms), ([, name, code]) => [
      name,
      code,
    ]),
  );
  assert.deepEqual(Object.keys(files), [
    'tests/hello.circuit.test.ts',
    'tests/refunds.circuit.test.ts',
    'circuit.config.ts',
  ]);
  await write(dir, { 'package.json': { name: 'first-project', private: true }, ...files });
  install(dir, tarball);
  run(cli(dir), ['test', '--output', 'json=run.json', '--output', 'junit=run.xml'], dir);
  run(cli(dir), ['report', 'run.json', '--out', 'run.html'], dir);
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, 'run.json'), 'utf8')).cases.map(({ verdict }) => verdict),
    ['pass', 'pass', 'pass'],
  );
  for (const file of ['run.xml', 'run.html'])
    assert.match(await readFile(join(dir, file), 'utf8'), /refunds an eligible order/);
}

const refunds = `import { defineAdapter, expect, test } from '${packageName}';
const agent = defineAdapter({
  name: 'refunds',
  capabilities: { tools: 'complete', models: 'unavailable', interceptTools: true },
  async execute(orderId, { callTool }) {
    await callTool('getOrder', { orderId });
    for (let i = 0; i < Number(process.env.REFUNDS ?? 1); i++) await callTool('issueRefund', { orderId });
    return 'done';
  },
});
test('refunds once', { trials: 3 }, async ({ run, tools }) => {
  tools.mock('getOrder', { eligible: true });
  tools.mock('issueRefund', { ok: true });
  expect(await run(agent, { input: 'ORD-1' })).toHaveCalledToolTimes('issueRefund', 1);
});
`;
const twice = { REFUNDS: '2' };

/** `config` is a config file of the old version, and what has to be deleted from it. */
async function upgrade(dir, version, config) {
  const [before, after] = [join(dir, 'before'), join(dir, 'after')];
  await write(before, {
    'package.json': { name: 'upgrade', private: true, type: 'module' },
    'refunds.circuit.test.js': refunds,
    ...(config && { 'circuit.config.ts': config.file }),
  });
  // Vitest 4.1, which the old versions use, stops npm 10 without this flag.
  install(before, packageName + '@' + version, '--legacy-peer-deps');
  const saved = async (folder, name, args, exit, env) =>
    write(folder, {
      [name]: spawnNode(cli(folder), ['test', '--reporter', 'json', ...args], folder, exit, env).stdout,
    });
  await saved(before, 'good.json', ['--save-baseline', 'good'], 0);
  await saved(before, 'bad.json', [], 1, twice);

  // The upgrade starts from the files and the lockfile of the old version.
  await cp(before, after, { recursive: true, filter: (path) => !path.endsWith('node_modules') });
  const evidence = join(after, '.circuit');
  const originals = [await contents(evidence), await readFile(join(after, 'bad.json'))];
  install(after, tarball);
  const circuit = (args, exit, env) => run(cli(after), args, after, exit, env);
  if (config) {
    assert.match(circuit(['test'], 2), config.error);
    await write(after, { 'circuit.config.ts': config.file.replace(config.remove, '') });
  }

  // An old baseline is refused before the run, and only replaced when that is asked for.
  assert.match(circuit(['test', '--compare', 'good'], 2), /reads format \d+\. Save it again with --save-baseline/);
  assert.match(circuit(['test', '--save-baseline', 'good'], 2), /Baseline good already exists/);
  // Old reports and records are read, and stay as they are.
  const { cases } = JSON.parse(await readFile(join(after, 'bad.json'), 'utf8'));
  assert.match(circuit(['inspect', cases[0].report.trials[0].artifacts[0]]), /"issueRefund"/);
  circuit(['report', 'good.json', 'bad.json', '--out', 'compared.html']);
  const page = await readFile(join(after, 'compared.html'), 'utf8');
  assert.match(page, /-100\.0 pp, from 100\.0% to 0\.0%/);
  assert.match(page, /issueRefund\.count/);
  circuit(['report', 'bad.json', '--out', 'bad.html']);
  const [records, report] = originals;
  const now = new Map(await contents(evidence));
  for (const [path, bytes] of records) assert.equal(now.get(path), bytes, path + ' changed');
  assert.deepEqual(await readFile(join(after, 'bad.json')), report);

  assert.match(circuit(['test', '--rerun', 'bad.json'], 1, twice), /1 failed/);
  assert.match(circuit(['test', '--rerun', 'bad.json']), /1 passed/);
  circuit(['test', '--save-baseline', 'good', '--update-baseline']);
  assert.match(circuit(['test', '--compare', 'good'], 1, twice), /pass rate 100\.0% to 0\.0%/);
  await saved(after, 'new.json', [], 0);
  return { before, after };
}

const workspace = (name) => ({
  [`packages/${name}/package.json`]: { name, private: true, type: 'module', scripts: { test: 'vitest run' } },
  // As the quickstart says, so that a plain Vitest run leaves out the Circuit tests.
  [`packages/${name}/vitest.config.js`]: `import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: { alias: { '#name': fileURLToPath(new URL('./name.js', import.meta.url)) } },
  test: { setupFiles: ['./setup.js'], exclude: [...configDefaults.exclude, '**/*.circuit.test.*'] },
});`,
  [`packages/${name}/name.js`]: `export default '${name}';`,
  [`packages/${name}/setup.js`]: `globalThis.setups = [...(globalThis.setups ?? []), '${name}'];`,
  [`packages/${name}/agent.circuit.test.js`]: `import name from '#name';
import { expect, test } from '${packageName}';
test('agent of ${name}', async ({ run }) => {
  expect((await run(() => [name, ...globalThis.setups], { input: null })).output).toEqual(['${name}', '${name}']);
});`,
  [`packages/${name}/unit.test.js`]: `import name from '#name';
import { expect, test } from 'vitest';
test('unit of ${name}', () => expect(name).toBe('${name}'));`,
});

async function twoPackages(dir) {
  await write(dir, {
    'package.json': { name: 'workspace', private: true, type: 'module', workspaces: ['packages/*'] },
    'vitest.config.js': `export default { test: { projects: ['packages/*'] } };`,
    ...workspace('api'),
    ...workspace('web'),
    'packages/api/read.js': `import { loadReport } from '${packageName}/report';
console.log((await loadReport(process.argv[2])).cases.map(({ name }) => name).sort().join());`,
  });
  install(dir, tarball);
  run(cli(dir), ['init'], dir);
  const names = async (...args) => {
    run(cli(dir), ['test', '--output', 'json=run.json', ...args], dir);
    const { cases } = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'));
    return cases.map(({ name }) => name).sort();
  };
  assert.deepEqual(await names(), ['agent of api', 'agent of web']);
  assert.match(run(join(dir, 'packages/api/read.js'), [join(dir, 'run.json')], dir), /^agent of api,agent of web\n/);
  assert.deepEqual(await names('packages/web'), ['agent of web']);
  const vitest = run(join(dir, 'node_modules/vitest/vitest.mjs'), ['run', '--reporter', 'verbose'], dir);
  assert.match(vitest, /unit of api/);
  assert.match(vitest, /unit of web/);
  assert.doesNotMatch(vitest, /agent of/);
  await write(dir, { 'packages/web/broken.circuit.test.js': `import 'not-installed';` });
  const listed = spawnNode(cli(dir), ['list'], dir, 2);
  assert.match(listed.stderr, /not-installed/);
  assert.match(listed.stdout, /agent of api/);
}

await withFolder('first project', quickstart);
console.log('The quickstart passed, with JSON, JUnit and HTML.');
await withFolder('upgrade', (dir) =>
  upgrade(dir, '0.8.0', {
    file: `import { defineConfig } from '${packageName}/config';
export default defineConfig({ include: ['**/*.circuit.test.js'], isolation: 'process' });`,
    error: /Unrecognized key: "isolation"/,
    remove: ", isolation: 'process'",
  }),
);
console.log('The upgrade from 0.8.0 passed.');
await withFolder('upgrade', async (dir) => {
  const { before, after } = await upgrade(dir, '0.42.0');
  // Someone who hasn't upgraded can read the new report.
  await write(before, {
    'read.js': `import { loadReport } from '${packageName}/report';
console.log((await loadReport(process.argv[2])).cases[0].name);`,
  });
  const report = join(after, 'new.json');
  assert.ok(JSON.parse(await readFile(report, 'utf8')).startedAt);
  assert.match(run(join(before, 'read.js'), [report], before), /^refunds once\n/);
});
console.log('The upgrade from 0.42.0 passed, and it reads the new report.');
await withFolder('workspace', twoPackages);
console.log('The workspace with two packages passed.');
