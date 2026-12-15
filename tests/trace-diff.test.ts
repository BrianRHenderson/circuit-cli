import { test, expect } from 'vitest';
import { createEnvironment, defineAdapter, runAgent } from '../src/core.js';
import { compareTraces } from '../src/trace-diff.js';
import { metrics, validateExecution } from '../src/records.js';

async function capture(reverse = false, tokens = 42) {
  const env = createEnvironment();
  env.tools.mock('read', { ok: true }).delay(reverse ? 0 : 15);
  env.tools.mock('write', { ok: true }).delay(reverse ? 15 : 0);
  env.model.respondWithText('ok', { tokens, cost: 0.01, source: 'provider' });
  return runAgent(
    defineAdapter({
      name: 'trace',
      capabilities: { tools: 'complete', models: 'complete' },
      async execute(_input, ctx) {
        await Promise.all([ctx.callTool('read', { n: 1 }), ctx.callTool('write', { n: 2 })]);
        await ctx.callModel('prompt');
        await ctx.callTool('read', { n: 3 }, ctx.lastModelEventId);
        return 'done';
      },
    }),
    { input: 'input' },
    env,
  );
}

test('ignores regenerated IDs and reversed parallel completions, including repeated and nested calls', async () => {
  const [a, b] = await Promise.all([capture(), capture(true)]);
  expect(a.id).not.toBe(b.id);
  expect(compareTraces(a, b)).toEqual({ verdict: 'pass', findings: [] });
});

test('reports the specific changed usage field', async () => {
  const result = compareTraces(await capture(), await capture(true, 43));
  expect(result.verdict).toBe('fail');
  expect(result.findings).toContainEqual({
    path: 'operations.layer1.model.usage.tokens',
    kind: 'difference',
    left: 42,
    right: 43,
  });
});

test('partial coverage is unknown, but a proven change wins', async () => {
  const a = await capture();
  const partial = validateExecution({
    ...a,
    coverage: { ...a.coverage, tools: 'partial' },
    provenance: {
      ...a.provenance,
      capabilities: { ...a.provenance.capabilities, tools: 'partial' },
    },
    metrics: metrics(a.events, { ...a.provenance.capabilities, tools: 'partial' }, a.metrics.durationMs),
  });
  expect(compareTraces(a, partial).verdict).toBe('inconclusive');
  expect(compareTraces(partial, await capture(true, 43)).verdict).toBe('fail');
});

test('redacted values remain unknown and never appear in findings', async () => {
  const a = await capture();
  const result = compareTraces(a, a, { secrets: ['prompt'] });
  expect(result.verdict).toBe('inconclusive');
  expect(JSON.stringify(result)).not.toContain('prompt');
});

test('reports all tied parallel changes before later changes', async () => {
  const a = await capture();
  const b = JSON.parse(JSON.stringify(a));
  for (const event of b.events) {
    if (
      event.type === 'tool.succeeded' &&
      (event.name === 'read' || event.name === 'write') &&
      event.sequence < 8
    )
      event.result = { ok: false };
    if (event.type === 'model.responded') event.usage.tokens = 99;
  }
  b.metrics.tokens = 99;
  const result = compareTraces(a, validateExecution(b));
  expect(result.verdict).toBe('fail');
  expect(
    result.findings
      .filter((f) => f.kind === 'difference')
      .map((f) => f.path)
      .sort(),
  ).toEqual(['operations.layer0.tool:read.result.ok', 'operations.layer0.tool:write.result.ok']);
});

test('does not guess ambiguous repeated sibling pairings', async () => {
  const a = await capture();
  const left = JSON.parse(JSON.stringify(a));
  const right = JSON.parse(JSON.stringify(a));
  for (const record of [left, right]) {
    for (const event of record.events) if ('name' in event && event.name === 'write') event.name = 'read';
  }
  for (const event of right.events)
    if (event.type === 'tool.succeeded' && event.sequence < 8) event.result = { changed: true };
  const result = compareTraces(validateExecution(left), validateExecution(right));
  expect(result.verdict).toBe('inconclusive');
  expect(result.findings).toContainEqual(expect.objectContaining({ reason: 'ambiguous pairing' }));
});

test('CLI returns verdict exit codes and redacts both streams', async () => {
  const { copyFile, mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { resolve, join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const root = resolve('.');
  await mkdir(join(root, '.circuit'), { recursive: true });
  const dir = await mkdtemp(join(root, '.circuit', 'trace-diff-test-'));
  try {
    const build = spawnSync(
      process.execPath,
      [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json', '--outDir', join(dir, 'dist')],
      { cwd: root, encoding: 'utf8' },
    );
    expect(build.status, build.stderr + build.stdout).toBe(0);
    await copyFile(join(root, 'package.json'), join(dir, 'package.json'));
    const a = await capture(),
      b = await capture(true, 43);
    const partial = {
      ...a,
      coverage: { ...a.coverage, tools: 'partial' },
      provenance: { ...a.provenance, capabilities: { ...a.provenance.capabilities, tools: 'partial' } },
      metrics: metrics(a.events, { ...a.provenance.capabilities, tools: 'partial' }, a.metrics.durationMs),
    };
    const masked = JSON.parse(JSON.stringify(a));
    masked.events.find((event: { type: string }) => event.type === 'model.requested').input =
      'secret-SENTINEL';
    for (const [name, value] of Object.entries({ a, b, partial, masked }))
      await writeFile(join(dir, `${name}.json`), JSON.stringify(value));
    await writeFile(join(dir, 'invalid.json'), '{"secret-SENTINEL":');
    await writeFile(join(dir, 'many.jsonl'), JSON.stringify(a) + '\n' + JSON.stringify(b) + '\n');
    await writeFile(
      join(dir, 'circuit.config.mjs'),
      "export default { redaction: { secrets: ['secret-SENTINEL'] } };\n",
    );
    const run = (left: string, right: string) =>
      spawnSync(
        process.execPath,
        [
          join(dir, 'dist', 'cli.js'),
          'diff',
          join(dir, left),
          join(dir, right),
          '--circuit-config',
          join(dir, 'circuit.config.mjs'),
        ],
        { cwd: dir, encoding: 'utf8' },
      );
    for (const [left, right, code] of [
      ['a.json', 'a.json', 0],
      ['a.json', 'b.json', 1],
      ['a.json', 'partial.json', 3],
      ['masked.json', 'masked.json', 3],
      ['invalid.json', 'a.json', 2],
      ['many.jsonl', 'a.json', 2],
    ] as const) {
      const result = run(left, right);
      expect(result.status, result.stderr + result.stdout).toBe(code);
      expect(result.stdout + result.stderr).not.toContain('secret-SENTINEL');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
