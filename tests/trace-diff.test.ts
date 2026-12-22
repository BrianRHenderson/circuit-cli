import { test, expect } from 'vitest';
import { createEnvironment, defineAdapter, runAgent } from '../src/core.js';
import { compareTraces } from '../src/trace-diff.js';
import { metrics, validateExecution } from '../src/records.js';
import { createCliSandbox } from './support/cli-sandbox.js';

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

test('a gap that both records have is only a note', async () => {
  const run = (output: string) => runAgent(() => output, { input: 'go' });
  const [a, same, other] = await Promise.all([run('done'), run('done'), run('failed')]);
  expect(compareTraces(a, same)).toEqual({
    verdict: 'pass',
    findings: [
      { path: 'coverage.tools', kind: 'note', reason: 'unavailable in both records' },
      { path: 'coverage.models', kind: 'note', reason: 'unavailable in both records' },
    ],
  });
  expect(compareTraces(a, other)).toMatchObject({ verdict: 'fail', findings: [{}, {}, { path: 'output' }] });
});

test('a missing call is unknown when both records can miss calls', async () => {
  const agent = defineAdapter({
    name: 'partial',
    capabilities: { tools: 'partial', models: 'complete' },
    async execute(input, ctx) {
      if (input === 'go') await ctx.callTool('read', {});
      return 'done';
    },
  });
  const run = async (input: string) => {
    const env = createEnvironment();
    env.tools.mock('read', 1);
    return runAgent(agent, { input }, env);
  };
  const [called, not] = await Promise.all([run('go'), run('stay')]);
  const result = compareTraces(called, validateExecution({ ...not, input: 'go', events: not.events.map((e) => (e.type === 'agent.started' ? { ...e, input: 'go' } : e)) }));
  expect(result.verdict).toBe('inconclusive');
  expect(result.findings).toContainEqual({
    path: 'operations.layer0.tool:read.count', kind: 'unknown', reason: 'operation coverage is incomplete',
  });
});

test('compares messages, memory and outputs in order', async () => {
  const run = (messages: string[], coverage: 'complete' | 'partial' = 'complete') =>
    runAgent(
      defineAdapter({
        name: 'observer',
        capabilities: { tools: 'complete', models: 'complete', messages: coverage, memory: 'complete' },
        execute(_input, ctx) {
          for (const content of messages) ctx.observe({ type: 'message', message: { role: 'assistant', content } });
          ctx.observe({ type: 'memory.read', name: 'plan', result: messages.length });
          return 'done';
        },
      }),
      { input: 'go' },
    );
  expect(compareTraces(await run(['a', 'b']), await run(['a', 'b']))).toEqual({ verdict: 'pass', findings: [] });
  expect(compareTraces(await run(['a', 'b']), await run(['b', 'a'])).findings).toEqual([
    { path: 'events.messages.0.content', kind: 'difference', left: 'a', right: 'b' },
    { path: 'events.messages.1.content', kind: 'difference', left: 'b', right: 'a' },
  ]);
  const count = { path: 'events.messages.count', kind: 'difference', left: 1, right: 2 };
  expect(compareTraces(await run(['a']), await run(['a', 'b'])).findings).toContainEqual(count);
  expect(compareTraces(await run(['a'], 'partial'), await run(['a', 'b'], 'partial')).findings).toContainEqual({
    path: 'events.messages.count', kind: 'unknown', reason: 'coverage is incomplete',
  });
});

test('an observation that moves past a call is a difference, but not one that overlaps it', async () => {
  const run = async (when: 'before' | 'during' | 'after') => {
    const env = createEnvironment();
    env.tools.mock('charge', 1).delay(5);
    const agent = defineAdapter({
      name: 'writer',
      capabilities: { tools: 'complete', models: 'complete', memory: 'complete' },
      async execute(_input, ctx) {
        const write = () => ctx.observe({ type: 'memory.write', name: 'plan', result: 1 });
        if (when === 'before') write();
        const call = ctx.callTool('charge', {});
        if (when === 'during') write();
        await call;
        if (when === 'after') write();
        return 'done';
      },
    });
    return runAgent(agent, { input: 'go' }, env);
  };
  const [before, during, after] = await Promise.all([run('before'), run('during'), run('after')]);
  const moved = { verdict: 'fail', findings: [{ path: 'events.memory.0.position', kind: 'difference' }] };
  expect(compareTraces(before, after)).toMatchObject(moved);
  expect(compareTraces(after, before)).toMatchObject(moved);
  expect(compareTraces(during, after)).toEqual({ verdict: 'pass', findings: [] });
});

test('message coverage is checked when there are messages, or when it differs', async () => {
  const run = (messages: 'complete' | 'partial' | 'unavailable') =>
    runAgent(
      defineAdapter({
        name: 'chat',
        capabilities: { tools: 'complete', models: 'complete', messages },
        execute(_input, ctx) {
          if (messages !== 'unavailable') ctx.observe({ type: 'message', message: { role: 'assistant', content: 'a' } });
          return 'done';
        },
      }),
      { input: 'go' },
    );
  expect(compareTraces(await run('partial'), await run('partial'))).toEqual({
    verdict: 'pass',
    findings: [{ path: 'coverage.messages', kind: 'note', reason: 'partial in both records' }],
  });
  expect(compareTraces(await run('complete'), await run('partial'))).toEqual({
    verdict: 'inconclusive',
    findings: [{ path: 'coverage.messages', kind: 'unknown', reason: 'coverage differs' }],
  });
});

test('identical records pass, also with repeated calls that have nested calls', async () => {
  const run = async () => {
    const env = createEnvironment();
    env.model.respondWithText('ok');
    env.model.respondWithText('ok');
    env.tools.mock('inner', 2);
    const agent = defineAdapter({
      name: 'nested',
      capabilities: { tools: 'complete', models: 'complete' },
      async execute(_input, ctx) {
        const turn = async () => {
          await ctx.callModel('prompt');
          await ctx.callTool('inner', {}, ctx.lastModelEventId);
        };
        await Promise.all([turn(), turn()]);
        return 'done';
      },
    });
    return runAgent(agent, { input: 'go' }, env);
  };
  const a = await run();
  expect(compareTraces(a, a).verdict).toBe('pass');
  expect(compareTraces(a, await run()).verdict).toBe('pass');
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
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { dir, cli, remove } = createCliSandbox('circuit-trace-diff-');
  try {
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
          cli,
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
    remove();
  }
}, 30000);
