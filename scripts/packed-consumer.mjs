// Installs the tarball that is given as its argument in a new project, and uses the command and the types.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { env, install, npm, npx, packageName, parseStdout, root, run, spawnNode, withFolder } from './packed.mjs';

/** Imports the names in tests/fixtures/exports.txt from the package, as types and as values. */
async function everyEntryPoint(dir, tsc, exported) {
  // Optional peers. Everything above ran without them.
  install(dir, 'ai@6', '@ai-sdk/provider@3', 'zod@4');
  const sections = (await readFile(join(root, 'tests/fixtures/exports.txt'), 'utf8')).trim().split(/\r?\n\r?\n/);
  const entries = sections.map((section) => {
    const [entry, ...names] = section.split(/\r?\n\s*/);
    return { entry, values: names.filter((name) => !name.startsWith('type ')), names };
  });
  assert.deepEqual(
    entries.map(({ entry }) => entry).sort(),
    Object.keys(exported)
      .map((path) => path.replace(/^\./, packageName))
      .sort(),
  );
  // A file for each entry point, because some names are in several.
  for (const [index, { entry, names }] of entries.entries())
    await writeFile(join(dir, `entry${index}.ts`), `export { ${names.join(', ')} } from '${entry}';\n`);
  await writeFile(
    join(dir, 'tsconfig.entries.json'),
    JSON.stringify({ extends: './tsconfig.json', include: ['entry*.ts'] }),
  );
  run(tsc, ['-p', 'tsconfig.entries.json'], dir);
  await writeFile(
    join(dir, 'entries.mjs'),
    `const names = {};
for (const entry of ${JSON.stringify(entries.map(({ entry }) => entry))})
  names[entry] = Object.keys(await import(entry)).sort();
console.log(JSON.stringify(names));`,
  );
  const found = parseStdout(spawnNode('entries.mjs', [], dir));
  for (const { entry, values } of entries) assert.deepEqual(found[entry], values.sort(), entry);
}

/** Compiles calls of `model.connect` against the declarations in the package. The source's own types hide what these lack. */
async function liveProviders(dir, tsc) {
  const guide = (await readFile(join(root, 'docs/guide/live-mode.md'), 'utf8')).replaceAll('\r\n', '\n');
  const [example] = guide.match(/^model\.connect\(async \(input, signal\) => \{\n[\s\S]*?^\}\);$/m);
  const files = {
    'guide.ts': `import { createEnvironment } from '${packageName}';
const { model } = createEnvironment();
declare function callMyLLM(
  input: unknown,
  options: { signal: AbortSignal },
): Promise<{ text: string; usage: { total: number }; cost: number }>;
${example}
`,
    'providers.ts': `import { createEnvironment, type ModelReply } from '${packageName}';
const { model } = createEnvironment();
model.connect((input, signal) => {
  const inferred: AbortSignal = signal;
  // @ts-expect-error the input is unknown until the provider checks it
  input.messages;
  return { result: { type: 'text', text: String(inferred.aborted) } };
});
// A provider may name what its own agent sends, and a function of its own has a wider reply.
interface Choice { messages: { content: string }[] }
model.connect(async (input: Choice) => ({ result: { type: 'text', text: input.messages[0]!.content } }));
const choose = (name: string) => async (input: Choice, signal: AbortSignal) => {
  signal.throwIfAborted();
  return { result: { type: 'text', text: name + input.messages.length }, usage: { tokens: 3, source: 'provider' } };
};
model.connect(choose('local'));
model.connect((): ModelReply => ({ result: { type: 'text', text: 'ok' } }));
// The parameters have their types too when the reply has none.
declare const opaque: () => Promise<unknown>;
model.connect(async (input, signal) => {
  const inferred: AbortSignal = signal;
  // @ts-expect-error the input is unknown until the provider checks it
  input.messages;
  return inferred.aborted ? undefined : opaque();
});
// @ts-expect-error a provider is a function
model.connect('provider');
// @ts-expect-error a number is no reply
model.connect(async () => 42);
// @ts-expect-error neither is an object that can't have a result
model.connect(async () => ({ text: 'ok' }));
// @ts-expect-error nor is one with only the usage
model.connect(async () => ({ usage: { tokens: 3 } }));
// @ts-expect-error nor is nothing
model.connect(async () => {});
// A helper has to say that its reply has a result, because an open type could be a number.
// @ts-expect-error
export const open = <T,>(call: () => Promise<T>) => model.connect(call);
// @ts-expect-error T could be undefined alone
export const maybeUndefined = <T extends ModelReply | undefined>(call: () => Promise<T>) => model.connect(call);
export const bounded = <T extends { result: unknown }>(call: () => Promise<T>) => model.connect(call);
`,
    // Each of these compiled with 1.0.0 and works, so it stays without errors.
    'compatible.ts': `import { createEnvironment, type ModelReply } from '${packageName}';
const { model } = createEnvironment();
interface Choice { messages: string[] }
// The result can be missing, and something else can't.
interface Answer { result?: ModelReply['result']; requestId: string }
// Like the AbortSignal of a package, which isn't the one of the platform.
interface OwnSignal { aborted: boolean; dispatchEvent(event: { own: true }): boolean }
declare const replies: {
  opaque(): Promise<unknown>;
  narrowed(input: Choice, signal?: AbortSignal | null): Promise<unknown>;
  object(): Promise<object>;
  record(): Promise<Record<string, unknown>>;
  perhaps(): Promise<ModelReply | undefined>;
  optional(): Promise<{ result?: ModelReply['result'] }>;
  counted(): Promise<{ result?: ModelReply['result']; usage: { tokens: number } }>;
  named(): Promise<Answer>;
  namedAtOnce(): Answer;
  namedPerhaps(): Promise<Answer | undefined>;
  namedThenable(): PromiseLike<Readonly<Answer>>;
  indexed(): Promise<{ [name: string]: unknown; requestId: string }>;
  outcome(): Promise<{ ok: true; result: ModelReply['result'] } | { ok: false; reason: string }>;
  thenable(): PromiseLike<ModelReply>;
  untyped(): any;
  throws(): never;
  signal(input: unknown, signal: OwnSignal): Promise<ModelReply>;
  namedSignal(input: unknown, signal: OwnSignal): Promise<Answer>;
};
for (const again of [
  model.connect(replies.opaque),
  model.connect(replies.narrowed),
  model.connect(replies.object),
  model.connect(replies.record),
  model.connect(replies.perhaps),
  model.connect(replies.optional),
  model.connect(replies.counted),
  model.connect(replies.named),
  model.connect(replies.namedAtOnce),
  model.connect(replies.namedPerhaps),
  model.connect(replies.namedThenable),
  model.connect(replies.indexed),
  model.connect(replies.outcome),
  model.connect(replies.thenable),
  model.connect(replies.untyped),
  model.connect(replies.throws),
  model.connect(replies.signal),
  model.connect(replies.namedSignal),
]) again.respondWithText('ok');
// A helper whose reply is bounded by a type that can have a result.
export const helpers = {
  bounded: <T extends Answer>(call: () => Promise<T>) => model.connect(call),
  thenable: <T extends Answer>(call: () => PromiseLike<T>) => model.connect(call),
  signal: <T extends Answer>(call: (input: unknown, signal: OwnSignal) => Promise<T>) => model.connect(call),
  object: <T extends object>(call: () => Promise<T>) => model.connect(call),
};
const stored: Parameters<typeof model.connect>[0] = replies.opaque;
model.connect(stored);
`,
  };
  // The example that wraps a client gets its types from another entry point, so it has a check of its own.
  for (const name of ['ollama.ts', 'roomie.ts'])
    files[name] = await readFile(join(root, 'examples/model-acceptance', name), 'utf8');
  files['node.d.ts'] = 'declare const process: { env: Record<string, string | undefined> };';
  for (const [name, source] of Object.entries(files)) await writeFile(join(dir, name), source);
  for (const include of [['guide.ts'], ['providers.ts'], ['compatible.ts'], ['roomie.ts', 'node.d.ts']]) {
    await writeFile(join(dir, 'tsconfig.live.json'), JSON.stringify({ extends: './tsconfig.json', include }));
    run(tsc, ['-p', 'tsconfig.live.json'], dir);
  }
}

await withFolder('consumer', async (dir) => {
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'circuit-consumer', private: true, type: 'module' }),
  );
  const installOutput = install(dir, process.argv[2], 'typescript@^5.7.2');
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
    `import { test, expect, defineAdapter, InfrastructureError, type Evaluator, type ModelReply } from '${packageName}';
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
test('deprecated criterion', async ({ run }) => {
  const evaluator: Evaluator = {
    evaluate: async ({ events }) => ({
      verdict: 'pass', criterion: 'Answers', explanation: 'It does', evidence: [{ eventId: events.at(-1)!.id }],
      evaluator: { provider: 'local', model: 'fixed' },
    }),
  };
  await expect(await run(() => 'yes', { input: null })).toSatisfy('Answers', evaluator);
});
const asking = defineAdapter<null, unknown>({
  name: 'asking',
  capabilities: { tools: 'unavailable', models: 'complete', live: true },
  execute: (_, context) => context.callModel('hi'),
});
const answer = { type: 'text' as const, text: 'ok' };
test('opaque live provider', { mode: 'live' }, async ({ run, model }) => {
  const provider = async (): Promise<unknown> => ({ result: answer });
  model.connect(provider);
  expect((await run(asking, { input: null })).output).toEqual(answer);
});
test('counted live provider', { mode: 'live' }, async ({ run, model }) => {
  const provider = async (): Promise<{ result?: ModelReply['result']; usage: { tokens: number } }> =>
    ({ result: answer, usage: { tokens: 3 } });
  model.connect(provider);
  const record = await run(asking, { input: null });
  expect([record.output, record.metrics.tokens]).toEqual([answer, 3]);
});
test('named live provider', { mode: 'live' }, async ({ run, model }) => {
  const provider = async (): Promise<{ result?: ModelReply['result']; requestId: string }> =>
    ({ result: answer, requestId: 'local-request' });
  model.connect(provider);
  const record = await run(asking, { input: null });
  // Only the result and the usage of a reply are read.
  expect([record.output, record.metrics.tokens]).toEqual([answer, null]);
  expect(JSON.stringify(record)).not.toContain('local-request');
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
 expect((globalThis as any).process.env.OPENAI_API_KEY).toBeUndefined();
});
`,
  );
  const tsc = join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
  run(tsc, ['-p', 'tsconfig.json'], dir);
  await liveProviders(dir, tsc);
  console.log(
    "The guide's live provider, the ones that 1.0.0 accepted and the wrapped client compiled, and wrong ones did not.",
  );
  const passed = run(npx, ['--no-install', 'circuit', 'test', '-t', 'installed package passes'], dir);
  if (!passed.includes('installed package passes') && !passed.includes('1 passed'))
    throw new Error(`Passing test was not reported:\n${passed}`);
  const failed = run(npx, ['--no-install', 'circuit', 'test', '-t', 'installed package fails'], dir, 1);
  if (!failed.includes('installed package fails')) throw new Error(`Failing assertion was not reported:\n${failed}`);
  run(npx, ['--no-install', 'circuit', 'test', '-t', 'deprecated criterion'], dir);
  const providers = run(npx, ['--no-install', 'circuit', 'test', '-t', 'live provider'], dir);
  for (const name of ['opaque', 'counted', 'named']) assert.match(providers, new RegExp(`PASS ${name} live provider`));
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
const same = parseReport(JSON.parse(readFileSync('failure.json', 'utf8')));
console.log('matched cases:', pairReports(report, same).summary.cases.matched);`,
  );
  assert.match(run('counts.mjs', [], dir), /failed trials: 1\nmatched cases: 2/);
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
      env: { ...env, NO_COLOR: '1' },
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
  await everyEntryPoint(dir, tsc, pkg.exports);
  console.log('Every public name of every entry point compiled, and every value was there at run time.');
  console.log('Packed consumer typecheck, CLI, reports, replay, baselines, projects and watch passed.');
});
