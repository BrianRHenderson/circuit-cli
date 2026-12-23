import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Run through npm so its bundled npm and npx entry points are available on both platforms.
const npm = process.env.npm_execpath;
if (!npm || !npm.endsWith('npm-cli.js')) throw new Error('Run this check with npm run test:package.');
const npx = join(dirname(npm), 'npx-cli.js');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { name: packageName } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
// Keep Vitest's working directory consistent with Node's resolved module paths
// when Windows TEMP uses different casing or a short (8.3) path.
const temp = await realpath(tmpdir());
// npm interprets '#' in a local package path as a URL fragment on Windows.
const dir = await mkdtemp(join(temp.includes('#') ? root : temp, '.circuit consumer-'));
function spawnNode(entry, args, cwd, expected = 0) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CI: 'true', NO_COLOR: '1' },
  });
  if (result.error || result.status !== expected)
    throw new Error(
      `${entry} ${args.join(' ')}: expected exit ${expected}, got ${result.status}\n${result.stdout}\n${result.stderr}`,
      { cause: result.error },
    );
  return result;
}
function run(entry, args, cwd, expected) {
  const { stdout, stderr } = spawnNode(entry, args, cwd, expected);
  return `${stdout}\n${stderr}`;
}
// Machine reports go to stdout. Messages such as "Saved baseline" go to stderr.
const parseStdout = (result) => JSON.parse(result.stdout);
try {
  const [packed] = parseStdout(spawnNode(npm, ['pack', '--json', '--pack-destination', dir], root));
  const tarball = packed.filename;
  // Derive the expected output from source so stale dist files cannot bless themselves.
  const expected = ['LICENSE', 'README.md', 'package.json'];
  for (const file of await readdir(join(root, 'src'), { recursive: true })) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const base = 'dist/' + file.slice(0, -3).replaceAll('\\', '/');
    expected.push(base + '.js', base + '.d.ts');
  }
  assert.deepEqual(packed.files.map((file) => file.path).sort(), expected.sort(), 'Unexpected npm package contents');
  console.log(`Verified all ${expected.length} files in ${tarball}`);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'circuit-consumer', private: true, type: 'module' }),
  );
  const installOutput = run(
    npm,
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--package-lock',
      '--fetch-retries=0',
      '--fetch-timeout=10000',
      `./${tarball}`,
      'typescript@^5.7.2',
    ],
    dir,
  );
  assert.doesNotMatch(installOutput, /warn install-scripts.*esbuild@/i);
  const { packages } = JSON.parse(await readFile(join(dir, 'package-lock.json'), 'utf8'));
  for (const [path, entry] of Object.entries(packages)) {
    const name = path.split('node_modules/').at(-1);
    if ([packageName, 'vitest', 'vite', 'rolldown', 'es-module-lexer'].includes(name)) console.log(path, entry.version);
    if (name.startsWith('@rolldown/binding-') && existsSync(join(dir, path)))
      console.log('Installed binding candidate (loading unverified)', name, entry.version);
  }
  assert.deepEqual(
    Object.keys(packages).filter((path) => path.endsWith('/esbuild')),
    [],
    'Installing Circuit should not pull in esbuild',
  );
  await writeFile(
    join(dir, 'vitest.config.ts'),
    `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['consumer.circuit.test.ts'] } });\n`,
  );
  await writeFile(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ['consumer.circuit.test.ts'],
    }),
  );
  await writeFile(
    join(dir, 'consumer.circuit.test.ts'),
    `import { test, expect, defineAdapter, InfrastructureError } from '${packageName}';
import { pairReports, type SavedReport } from '${packageName}/report';
import { checkAdapterConformance } from '${packageName}/testing';
const adapter = defineAdapter<number, { value: number }>({ name: 'typed', capabilities: { tools: 'unavailable', models: 'unavailable' }, execute: value => ({ value }) });
test('installed package passes', async ({ run, conversation }) => {
  const checks = await checkAdapterConformance({ createAdapter: () => adapter });
  expect(checks.every(check => check.status === 'unsupported')).toBe(true);
  const sync = await run((value: string) => value.length, { input: 'ok' });
  const asyncResult = await run(async (value: number) => ({ value }), { input: 2 });
  const adapted = await run(adapter, { input: 3 });
  const turn = await conversation(adapter).send(4);
  expect(adapted.output).toMatchSchema(value => value.value === 3);
  // @ts-expect-error predicates receive the inferred output
  if (false) expect(adapted.output).toMatchSchema(value => value.missing === 1);
  const number: number = sync.output;
  const object: { value: number } = asyncResult.output;
  const adaptedValue: number = adapted.output.value + turn.output.value;
  // @ts-expect-error input and output inference must reject a mismatched type
  const wrong: string = sync.output;
  if (false) {
    // @ts-expect-error adapters must receive the declared input type
    await run(adapter, { input: 'wrong' });
    // @ts-expect-error conversation inputs retain the adapter's declared type
    await conversation(adapter).send('wrong');
    const change: number | null = pairReports({} as SavedReport, {} as SavedReport).summary.passRateChange;
    // @ts-expect-error the change is null when no case can be compared
    change.toFixed(1);
  }
  expect([number, object.value, adaptedValue]).toEqual([2, 2, 7]);
});
test('installed package fails', () => { expect(1).toBe(2); });
test('insufficient coverage', async ({run}) => { expect(await run(()=>'yes',{input:null})).not.toHaveCalledTool('missing'); });
test('application error', async ({run}) => { await run(()=>{throw Error('Bearer hidden-secret')},{input:null}); });
test('infrastructure error', async ({run}) => { await run(()=>{throw new InfrastructureError('Bearer hidden-secret')},{input:null}); });
test('soft checks', async ({run,soft}) => {
 const record=await run(()=>true,{input:null});
 await soft(()=>expect(record).toCompleteWithin(0));
 await soft(()=>expect(record).toCompleteWithin(0));
});
test.skip('skipped case',()=>{});
test('token=dummy "quoted"',()=>{});
test('trial override', async ({run}) => {
 const record=await run((x:number)=>x,{input:1});expect(record.output).toBe(1);
});
`,
  );
  const tsc = join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
  run(tsc, ['-p', 'tsconfig.json'], dir);
  const passed = run(npx, ['--no-install', 'circuit', 'test', '-t', 'installed package passes'], dir);
  if (!passed.includes('installed package passes') && !passed.includes('1 passed'))
    throw new Error(`Passing test was not reported:\n${passed}`);
  const failed = run(npx, ['--no-install', 'circuit', 'test', '-t', 'installed package fails'], dir, 1);
  if (!failed.includes('installed package fails')) throw new Error(`Failing assertion was not reported:\n${failed}`);
  const cli = join(dir, 'node_modules', packageName, 'dist', 'cli.js');
  const invoke = (args, code = 0) => run(cli, args, dir, code);
  const invokeJson = (args, code = 0) => parseStdout(spawnNode(cli, args, dir, code));
  assert.match(invoke(['init']), /Created/);
  assert.match(invoke(['init']), /already exists/);
  assert.match(invoke(['list', 'consumer.circuit.test.ts', '-t', 'passes']), /installed package passes/);
  // The config init writes must also load in a CommonJS package (no "type": "module").
  const manifestPath = join(dir, 'package.json');
  const consumerManifest = await readFile(manifestPath, 'utf8');
  await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(consumerManifest), type: undefined }));
  assert.match(invoke(['list', 'consumer.circuit.test.ts', '-t', 'passes']), /installed package passes/);
  await writeFile(manifestPath, consumerManifest);
  assert.match(invoke(['test', '--help', '--vitest']), /--project/);
  const configPath = join(dir, 'circuit.config.ts');
  const originalConfig = await readFile(configPath, 'utf8');
  await writeFile(configPath, "export default { redaction: { secrets: ['name', 'file'] } };");
  const listArgs = ['list', 'consumer.circuit.test.ts', '-t', 'token=dummy'];
  const listed = invokeJson([...listArgs, '--reporter', 'json']);
  assert.match(listed[0].file, /consumer\.circuit\.test\.ts$/);
  assert.match(invoke(listArgs), /consumer\.circuit\.test\.ts > .*token=\[REDACTED\]/);
  await writeFile(configPath, originalConfig);
  assert.equal(listed.length, 1);
  assert.doesNotMatch(JSON.stringify(listed), /dummy/);
  assert.match(listed[0].name, /REDACTED/);
  assert.match(invoke(['test', '-t', 'no matching name'], 2), /No tests/);
  assert.match(invoke(['test', 'absent-file'], 2), /No tests/);
  const unknown = invokeJson(['test', '-t', 'insufficient coverage', '--reporter', 'json'], 3);
  const inconclusive = unknown.cases.find((c) => c.verdict === 'inconclusive');
  const artifact = inconclusive.report.trials[0].artifacts[0];
  assert.match(invoke(['inspect', artifact]), /agent.completed/);
  await writeFile(
    join(dir, 'check.mjs'),
    "export default record => record.mode === 'replay' && record.output === 'yes';",
  );
  assert.match(invoke(['replay', artifact, '--check', 'check.mjs']), /"verdict":"pass"/);
  const failure = invokeJson(['test', '-t', 'soft checks|insufficient coverage', '--reporter', 'json'], 1);
  await writeFile(join(dir, 'failure.json'), JSON.stringify(failure));
  await writeFile(
    join(dir, 'counts.mjs'),
    `import { readFileSync } from 'node:fs';
import { loadReport, pairReports, parseReport } from '${packageName}/report';
const report = await loadReport('failure.json');
console.log('failed trials:', report.cases.reduce((total, { counts }) => total + counts.failed, 0));
const { pairs } = pairReports(report, parseReport(JSON.parse(readFileSync('failure.json', 'utf8'))));
console.log('pairs:', pairs.length === report.cases.length);`,
  );
  assert.match(run('counts.mjs', [], dir), /failed trials: 1\npairs: true/);
  const failedTrial = failure.cases.find((c) => c.name === 'soft checks').report.trials[0];
  assert.equal(failedTrial.attempts[0].findings.length, 2);
  assert.equal(failedTrial.verdict, 'fail');
  const mixed = invoke(['test', '--reporter', 'junit'], 2);
  assert.match(mixed, /type="inconclusive"/);
  assert.match(mixed, /type="fail"/);
  assert.match(mixed, /type="error"/);
  assert.match(mixed, /type="skip"/);
  assert.doesNotMatch(mixed, /hidden-secret/);
  const baseline = ['test', '-t', 'trial override', '--trials', '2', '--reporter', 'json'];
  const saving = spawnNode(cli, [...baseline, '--save-baseline', 'original'], dir);
  assert.match(saving.stderr, /Saved baseline original/);
  const data = parseStdout(saving);
  assert.equal(data.cases.find((c) => c.verdict === 'pass').report.trials.length, 2);
  const comparison = invokeJson([...baseline, '--compare', 'original']);
  assert.equal(comparison.comparison[0].state, 'matched');
  await writeFile(
    join(dir, 'vitest.config.ts'),
    "export default {test:{projects:[{test:{name:'existing',include:['consumer.circuit.test.ts']}}]}}",
  );
  assert.match(invoke(['test', '--project', 'existing', '-t', 'trial override']), /PASS trial override/);
  await new Promise((resolveWatch, rejectWatch) => {
    const worker = spawn(process.execPath, [cli, 'test', '--watch', '-t', 'trial override'], {
      cwd: dir,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: 'pipe',
    });
    let log = '',
      stopping = false;
    const timeout = setTimeout(() => {
      worker.kill();
      rejectWatch(Error('Watch did not stop: ' + log));
    }, 25000);
    worker.stdout.on('data', (chunk) => {
      log += chunk;
      if (!stopping && log.includes('PASS trial override')) {
        stopping = true;
        worker.stdin.write('q\n');
      }
    });
    worker.stderr.on('data', (chunk) => {
      log += chunk;
    });
    worker.on('error', rejectWatch);
    worker.on('exit', (code) => {
      clearTimeout(timeout);
      if (code === 0 && stopping) resolveWatch();
      else rejectWatch(Error('Watch exited ' + code + ' ' + log));
    });
  });
  const pkg = JSON.parse(await readFile(join(dir, 'node_modules', packageName, 'package.json'), 'utf8'));
  if (pkg.name !== packageName) throw new Error('Unexpected installed package name.');
  // Use the consumer's installed Vitest, with no config filtering discovery for us.
  const suiteDir = await mkdtemp(join(dir, 'mixed-'));
  const manifest = join(suiteDir, 'package.json');
  await writeFile(
    manifest,
    JSON.stringify({
      private: true,
      type: 'module',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: packages['node_modules/vitest'].version },
    }),
  );
  // Stop Vitest from inheriting the parent fixture's projects config.
  await writeFile(join(suiteDir, 'vitest.config.ts'), 'export default {};');
  const ordinary = 'ordinary.test.ts';
  const agents = ['agent.circuit.test.ts', 'agent.circuit.test.js'];
  for (const file of [ordinary, ...agents]) {
    const from = file === ordinary ? 'vitest' : packageName;
    await writeFile(join(suiteDir, file), `import { test } from '${from}'; test('${file}', () => {});`);
  }
  await writeFile(join(suiteDir, agents[0] + '.snap'), 'not executable');
  const vitest = join(dir, 'node_modules', 'vitest', 'vitest.mjs');
  const discovered = run(vitest, ['list', '--filesOnly'], suiteDir);
  for (const file of [ordinary, ...agents]) assert.ok(discovered.includes(file), discovered);
  // Paste the flag that init prints into the raw file, as a user would.
  const flag = run(cli, ['init'], suiteDir).match(/--exclude .*/)[0];
  const consumer = await readFile(manifest, 'utf8');
  await writeFile(
    manifest,
    consumer.replace('"vitest run"', () => '"vitest run ' + flag + '"'),
  );
  run(npm, ['test', '--', '--reporter=json', '--outputFile=unit.json'], suiteDir);
  const unit = JSON.parse(await readFile(join(suiteDir, 'unit.json'), 'utf8'));
  assert.deepEqual(
    unit.testResults.flatMap((r) => r.assertionResults.map((a) => a.title)),
    [ordinary],
  );
  const circuit = parseStdout(spawnNode(cli, ['test', '--reporter', 'json'], suiteDir));
  assert.deepEqual(circuit.cases.map((c) => c.name).sort(), agents.sort());
  console.log('Mixed Vitest and Circuit discovery passed.');
  console.log('Packed consumer typecheck, CLI, reports, replay, baselines, projects and watch passed.');
} finally {
  await rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 150,
  });
}
