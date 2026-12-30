import { test as unit } from 'vitest';
import { z } from 'zod';
import { redactionPolicy, redactRecord } from '../src/redaction.js';
import { executionSchema, validateExecution } from '../src/records.js';
import {
  test,
  expect,
  defineAdapter,
  runAgent,
  createEnvironment,
  ExecutionError,
  InconclusiveError,
  findingsFor,
  defineMatcher,
  saveExecution,
  loadExecution,
  replay,
  redact,
  safeEvidence,
  storeExecution,
  evaluate,
} from '../src/index.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('rejects evidence that JSON would change, without invoking accessors', async () => {
  let accessed = false;
  const getter = {
    get value() {
      accessed = true;
      return 1;
    },
  };
  for (const input of [
    undefined,
    -0,
    [undefined],
    { a: undefined },
    new Array(2),
    Object.assign([1], { x: 3 }),
    Object.defineProperty({}, 'hidden', { value: 1 }),
    { [Symbol()]: 4 },
    getter,
    new (class Foo {
      value = 1;
    })(),
    new Proxy({}, {}),
  ]) {
    try {
      await runAgent(() => 1, { input });
      throw Error('accepted invalid input');
    } catch (error) {
      expect(error).toBeInstanceOf(ExecutionError);
      const record = (error as ExecutionError).execution;
      expect(record.inputAvailable).toBe(false);
      expect(validateExecution(JSON.parse(JSON.stringify(record)))).toEqual(record);
    }
  }
  expect(accessed).toBe(false);
  const empty = await runAgent(() => undefined, { input: null });
  expect(empty.outputAvailable).toBe(false);
  expect(empty.coverage.output).toBe('unavailable');
  await expect(runAgent(() => ({ x: undefined }), { input: 1 })).rejects.toMatchObject({
    execution: { status: 'failed', outputAvailable: false },
  });
  await expect(runAgent(() => 0, null as never)).rejects.toMatchObject({
    execution: { status: 'failed' },
  });
});

unit.each([
  ['Bearer examplePartRemaining', 'examplePart', 'Bearer [REDACTED]'],
  ['Basic abcdef==', 'cde', 'Basic [REDACTED]'],
  ['sk-abcdefghijk', 'def', '[REDACTED]'],
  ['ghp_abcdefghijk', 'abc', '[REDACTED]'],
  ['AKIA1234567890123456', '5678', '[REDACTED]'],
  ['token=abcdef; next', 'token=abc', '[REDACTED]; next'],
])('masks overlapping credential and literal in %s', (value, secret, expected) => {
  expect(redact(value, { secrets: [secret] })).toBe(expected);
});

unit.each([
  // As Vitest writes a value into the message of a failed assertion.
  ["{ id: 7, apiKey: 'two words' }", "{ id: 7, apiKey: '[REDACTED]' }"],
  ['"clientSecret": "it\'s \\"two\\" words",\n  "id": 7', '"clientSecret": "[REDACTED]",\n  "id": 7'],
  ["{ customerNote: 'two w…' } to equal { id: 7 }", "{ customerNote: '[REDACTED]' } to equal { id: 7 }"],
  // JSON inside other text, also when it was encoded twice.
  ['Refused {"password":"two words","id":7}', 'Refused {"password":"[REDACTED]","id":7}'],
  ['Sent "{\\"password\\":\\"two words\\",\\"id\\":7}"', 'Sent "{\\"password\\":\\"[REDACTED]\\",\\"id\\":7}"'],
  ['Refused {"customerNote":1234,"id":7}', 'Refused {"customerNote":[REDACTED],"id":7}'],
  ['Refused {"authorization":"Digest two words"}', 'Refused {"authorization":"[REDACTED]"}'],
  // Cut off before the closing quote.
  ["password: 'two words\nid: 7", "password: '[REDACTED]\nid: 7"],
  ['grant_type=refresh&client_secret=two&id=7, next', 'grant_type=refresh&client_secret=[REDACTED], next'],
  // Prose isn't an assignment, and a name inside a longer one isn't that name.
  ['Customer note: call back. customerNote: call back', 'Customer note: call back. customerNote: call back'],
  ["{ tokens: 'two words', myCustomerNote: 'kept' }", "{ tokens: 'two words', myCustomerNote: 'kept' }"],
  ["pre-order: 'kept', pre.order: 'kept', order: 'two'", "pre-order: 'kept', pre.order: 'kept', order: '[REDACTED]'"],
  [
    'Got {"purchase-order":"kept","pre.order":"kept","ORDER":"two"}',
    'Got {"purchase-order":"kept","pre.order":"kept","ORDER":"[REDACTED]"}',
  ],
  // Where a value ends: after escaped quotes and backslashes, on another line, or cut off before the next name.
  [String.raw`{ password: 'a\\', apiKey: 'two', id: 7 }`, "{ password: '[REDACTED]', apiKey: '[REDACTED]', id: 7 }"],
  [String.raw`password: 'it\'s private', apiKey: 'two'`, "password: '[REDACTED]', apiKey: '[REDACTED]'"],
  ["privateKey: 'first line\nsecond line', id: 7", "privateKey: '[REDACTED]', id: 7"],
  ["password: 'cut off\napiKey: 'two'", "password: '[REDACTED]\napiKey: '[REDACTED]'"],
])('masks the value of a sensitive name in %j', (text, expected) => {
  const rules = { keys: ['customerNote', 'order'] };
  expect(redact(text, rules)).toBe(expected);
  // Evidence is redacted again on the way into a report.
  expect(redact(expected, rules)).toBe(expected);
});

unit('a dollar sign can introduce a credential variable without making it part of a longer name', () => {
  const text = '$password = \'CANARY\'; $token = "two words"; $apiKey = plain';
  expect(redact(text)).toBe('$password = \'[REDACTED]\'; $token = "[REDACTED]"; $apiKey = [REDACTED]');
  const other = "myPassword = 'public'; my$password = 'public'; $order = 'public'";
  expect(redact(other, { keys: ['order'] })).toBe(other);
});

unit('an assignment inside a complete multiline credential does not expose its last line', () => {
  const text = 'credentials: \'first\npassword: "second"\nLAST-CANARY\', id: 7';
  expect(redact(text)).toBe("credentials: '[REDACTED]', id: 7");
});

unit('a quote at a different escape depth cannot truncate a multiline credential', () => {
  const text = 'credentials: "first\npassword: \\"second\\"\nLAST-CANARY", id: 7';
  expect(redact(text)).toBe('credentials: "[REDACTED]", id: 7');
});

unit('an apostrophe inside the next credential cannot end a truncated diagnostic', () => {
  const text = 'password: \'cut off\napiKey: "it\'s LAST-CANARY", id: 7';
  expect(redact(text)).toBe('password: \'[REDACTED]\napiKey: "[REDACTED]", id: 7');
});

unit('a literal crossing JSON syntax stays covered when an overlapping number is masked', () => {
  const text = '{"account":12345,"pin":6789}';
  const across = '12345,"pin":6789';
  for (const secrets of [
    ['1234', across],
    [across, '1234'],
  ]) {
    const safe = redact(text, { secrets }) as string;
    expect(JSON.parse(safe)).toBe('[REDACTED]');
    expect(redact(safe, { secrets })).toBe(safe);
  }
  expect(JSON.parse(redact(text, { secrets: ['1234'] }) as string)).toEqual({ account: '[REDACTED]', pin: 6789 });
});

unit('redacting one string cannot hide a literal spanning two JSON values', () => {
  const text = '["left", "right"]';
  expect(JSON.parse(redact(text, { secrets: ['left', 'eft", "right'] }) as string)).toBe('[REDACTED]');
  const nested = '{"note":"left, right","other":7}';
  expect(JSON.parse(redact(nested, { secrets: ['left', 'eft, right'] }) as string)).toEqual({
    note: '[REDACTED]',
    other: 7,
  });
});

unit('saved records and evaluator packets cover quoted credentials and overlapping encoded secrets', async () => {
  const record = await runAgent(
    () => ({
      command: "$password = 'VAR-CANARY'",
      block: 'credentials: \'first\npassword: "second"\nLAST-CANARY\'',
      data: '{"account":12345,"pin":6789}',
      label: 'retain this',
    }),
    { input: null },
  );
  const options = { secrets: ['1234', '12345,"pin":6789'] };
  const dir = await mkdtemp(join(tmpdir(), 'redaction-'));
  try {
    const path = join(dir, 'record.json');
    await saveExecution(record, path, options);
    const saved = await readFile(path, 'utf8');
    let received = '';
    await evaluate(
      record,
      'test',
      {
        async evaluate(packet, requirement) {
          received = JSON.stringify(packet);
          return {
            criterion: requirement.criterion,
            verdict: 'pass',
            explanation: 'ok',
            evidence: [{ eventId: packet.events[0]!.id }],
            evaluator: { provider: 'test', model: 'test' },
          };
        },
      },
      options,
    );
    for (const text of [saved, received]) {
      expect(text).toContain('retain this');
      expect(text).not.toContain('CANARY');
      expect(JSON.parse(text).output.data).toBe(JSON.stringify('[REDACTED]'));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

unit('a literal backslash before an encoded closing quote does not hide the next property', () => {
  const payload = { apiKey: 'a\\', password: 'CANARY', label: 'unchanged' };
  const sent = (object: typeof payload) => 'Sent ' + JSON.stringify(JSON.stringify(object));
  expect(redact(sent(payload))).toBe(sent({ ...payload, apiKey: '[REDACTED]', password: '[REDACTED]' }));
});

unit('literal numeric secrets in encoded JSON leave other values intact', () => {
  const options = { secrets: ['1234'] };
  const safe = redact('{"account":1234,"status":"approved","other":42}', options) as string;
  expect(JSON.parse(safe)).toEqual({ account: '[REDACTED]', status: 'approved', other: 42 });
  expect(redact(safe, options)).toBe(safe);
  const untouched = ' { "account" : 9876 } ';
  expect(redact(untouched, options)).toBe(untouched);
});

unit('a secret spanning JSON syntax cannot expose the raw text or break parsing', () => {
  const text = '{"left":"part","right":"other"}';
  const safe = redact(text, { secrets: ['part","right":"other'] }) as string;
  expect(JSON.parse(safe)).toBe('[REDACTED]');
});

unit('credential patterns cannot merge keys in encoded JSON', async () => {
  const text = '{"token=first":1,"token=second":2}';
  expect(() => redact(text)).toThrow('merge object keys');
  expect(JSON.parse(redact('{"token=first":1,"other":2}') as string)).toEqual({ 'token=[REDACTED]': 1, other: 2 });
  const record = await runAgent(() => text, { input: null });
  let called = false;
  await expect(
    evaluate(record, 'test', {
      async evaluate() {
        called = true;
        throw Error('unexpected judge call');
      },
    }),
  ).rejects.toThrow('merge object keys');
  expect(called).toBe(false);
  const dir = await mkdtemp(join(tmpdir(), 'redaction-'));
  try {
    const path = join(dir, 'record.json');
    await expect(saveExecution(record, path)).rejects.toThrow('merge object keys');
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

unit('masking text inside encoded JSON leaves valid JSON', () => {
  const text = JSON.stringify({ a: "token=abc and password: 'cut off", b: "it's useful" });
  const safe = redact(text) as string;
  expect(JSON.parse(safe)).toEqual({ a: "token=[REDACTED] and password: '[REDACTED]", b: "it's useful" });
  expect(redact(safe)).toBe(safe);
});

unit('text with many sensitive names is redacted in linear time', () => {
  const start = performance.now();
  for (const text of ["password: 'x ", 'password: "', '"password": \\\\', 'token = '])
    redact(text.repeat(100_000), { keys: ['customerNote'] });
  expect(performance.now() - start).toBeLessThan(5_000);
});

test('merges millions of overlapping literal matches in repetitive evidence', () => {
  const secrets = Array.from({ length: 10 }, (_, i) => 'a'.repeat(i + 1));
  expect(redact('x' + 'a'.repeat(1_000_000) + 'y', { secrets })).toBe('x[REDACTED]y');
});

unit('handles long overlapping literals and partial prefix matches', () => {
  const secret = 'ab'.repeat(100_000);
  expect(redact('x' + secret + secret + 'ay', { secrets: [secret] })).toBe('x[REDACTED]ay');
  expect(redact('abababacaba', { secrets: ['ababaca'] })).toBe('ab[REDACTED]ba');
});

unit('requires a policy for arbitrary data anywhere in the execution schema', () => {
  expect(() => redactionPolicy(executionSchema)).not.toThrow();
  for (const field of [z.unknown(), z.any(), z.record(z.string(), z.number())]) {
    const extended = executionSchema.extend({ extra: z.array(z.strictObject({ field: field.optional() })) });
    expect(() => redactionPolicy(extended)).toThrow('Missing redaction policy');
  }
});

unit('duplicate JSON members cannot hide earlier values from evidence redaction', async () => {
  const input = '[{"password":"hidden-value","pass\\u0077ord":"[REDACTED]"}]';
  const clean = ' [ { "label" : "a:b", "x": 1 }, {"x": 2} ] ';
  const safe = safeEvidence(await runAgent(() => clean, { input }));
  expect(JSON.stringify(safe)).not.toContain('hidden-value');
  expect(safe.provenance.redacted).toBe(true);
  expect(safe.output).toBe(clean);
});

unit('preserves schema constants while masking identical payload text', async () => {
  const record = await runAgent(() => 'completed', { input: 'mock' });
  const safe = safeEvidence(record, { secrets: ['completed', 'mock', 'agent.started'] });
  expect(safe).toMatchObject({ status: 'completed', mode: 'mock', input: '[REDACTED]', output: '[REDACTED]' });
  expect(safe.events[0]?.type).toBe('agent.started');
});

unit('uses the response schema for nested calls and masks dictionaries in reports', async () => {
  const record = await runAgent(() => 1, {
    input: null,
    metadata: { sampling: { hidden: 1 }, toolDefinitions: { hidden: { hidden: true } } },
  });
  const options = { secrets: ['hidden', 'calls', 'input', 'name'] };
  const safe = safeEvidence(record, options);
  expect(safe.provenance.sampling).toEqual({ '[REDACTED]': 1 });
  expect(safe.provenance.toolDefinitions).toEqual({ '[REDACTED]': { '[REDACTED]': true } });
  const call = { name: 'lookup', input: { hidden: { name: 'hidden' } } };
  const event = { type: 'model.responded', result: { type: 'tool_calls', calls: [call] } };
  const report = redactRecord({ records: [{ events: [event] }] }, options);
  expect(report).toEqual({
    records: [
      {
        events: [
          {
            type: 'model.responded',
            result: {
              type: 'tool_calls',
              calls: [{ name: 'lookup', input: { '[REDACTED]': { '[REDACTED]': '[REDACTED]' } } }],
            },
          },
        ],
      },
    ],
  });
});

test('preserves execution fields while masking the same names inside payloads', async () => {
  const run = await runAgent(() => ({ output: 'name' }), { input: { name: 'hello' } });
  const safe = safeEvidence(run, { secrets: ['output', 'name', 'events', 'provenance'] });
  expect(safe.output).toEqual({ '[REDACTED]': '[REDACTED]' });
  expect(safe.input).toEqual({ '[REDACTED]': 'hello' });
  expect(safe.events[0]).toMatchObject({ input: safe.input });
  expect(safe.provenance.redacted).toBe(true);
});

test('redacts overlapping secrets and dynamic keys in stored and evaluated evidence', async () => {
  for (const secrets of [
    ['apple', 'apple pie'],
    ['apple pie', 'apple'],
  ]) {
    expect(redact({ 'apple pie': 'apple pie' }, { secrets })).toEqual({
      '[REDACTED]': '[REDACTED]',
    });
    expect(redact('abcdef', { secrets: ['abc', 'cde'] })).toBe('[REDACTED]f');
    expect(() => redact({ apple: 1, 'apple pie': 2 }, { secrets })).toThrow('merge object keys');
    const run = await runAgent(() => ({ nested: { 'apple pie': 'apple pie' } }), { input: null });
    const dir = await mkdtemp(join(tmpdir(), 'redaction-'));
    try {
      const path = join(dir, 'record.json');
      await saveExecution(run, path, { secrets });
      expect(await readFile(path, 'utf8')).not.toMatch(/apple| pie/);
      await evaluate(
        run,
        'test',
        {
          async evaluate(packet, criterion) {
            expect(JSON.stringify(packet)).not.toMatch(/apple| pie/);
            return {
              criterion: criterion.criterion,
              verdict: 'pass',
              explanation: 'ok',
              evidence: [{ eventId: packet.events[0]!.id }],
              evaluator: { provider: 'test', model: 'test' },
            };
          },
        },
        { secrets },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('rejects unsafe artifact IDs and stores generated IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-id-'));
  try {
    const record = await runAgent(() => 1, { input: null });
    for (const id of ['../escape', '..\\escape', 'CON', 'lpt1', 'bad.name', 'file:stream']) {
      await expect(storeExecution({ ...record, id }, dir)).rejects.toThrow('Invalid execution ID');
    }
    expect(await loadExecution(await storeExecution(record, dir))).toEqual(record);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const parallel = defineAdapter<string, string>({
  name: 'parallel',
  capabilities: {
    tools: 'complete',
    models: 'complete',
    interceptTools: true,
    interceptModels: true,
  },
  async execute(input, ctx) {
    const parent = ctx.observe({
      type: 'message',
      message: { role: 'user', content: input },
    });
    await Promise.all([ctx.callTool('slow', { id: 1 }, parent), ctx.callTool('fast', { id: 2 }, parent)]);
    ctx.observe({ type: 'memory.write', name: 'id', result: 1 });
    await ctx.callModel(input);
    return input;
  },
});
async function capture() {
  const env = createEnvironment();
  env.tools.mock('slow', 1).delay(10);
  env.tools.mock('fast', 2);
  env.model.respondWithText('ok', {
    tokens: 42,
    cost: 0.01,
    source: 'estimate',
    pricing: 'test schedule',
  });
  return runAgent(parallel, { input: 'test', turnId: 'turn-1' }, env);
}
test('uses request order unless completion is explicit and keeps related IDs', async () => {
  const run = await capture();
  expect(run).toHaveCalledToolsInOrder(['slow', 'fast']);
  expect(run).toHaveCalledToolsInOrder(['fast', 'slow'], 'completion');
  expect(run).not.toHaveCalledToolsInOrder(['slow', 'fast'], 'completion');
  expect(run.events.every((e) => e.turnId === 'turn-1')).toBe(true);
  expect(run.events[2]?.parentId).toBe(run.events[1]?.id);
  expect(run).toHaveModelCallsAtMost(1);
  expect(run).toHaveTokensAtMost(42);
  expect(run).toHaveToolCallsAtMost(2);
  expect(run).toHaveCostAtMost(0.01);
  expect(run).not.toHaveCostAtMost(0.001);
  expect(findingsFor(run)).toHaveLength(8);
  const unknown = await runAgent(() => 0, { input: null });
  expect(() => expect(unknown).not.toHaveCostAtMost(0)).toThrow(InconclusiveError);
  expect(() => expect(unknown).toHaveModelCallsAtMost(1)).toThrow(InconclusiveError);
  expect(findingsFor(unknown)[0]?.verdict).toBe('inconclusive');
});
test('reads the steps metric of older records only when it equals modelCalls', async () => {
  const run = await capture();
  const older = (steps: number) => ({ ...run, metrics: { ...run.metrics, steps } });
  expect(run.metrics).not.toHaveProperty('steps');
  expect(validateExecution(older(1)).metrics.modelCalls).toBe(1);
  expect(() => validateExecution(older(2))).toThrow('metrics');
});
declare module 'vitest' {
  interface Matchers<R, T> {
    toObserveCount(n: number): Promise<void>;
  }
}
defineMatcher('toObserveCount', {
  requires: ['tools'],
  async check(record, n: number) {
    return {
      pass: record.metrics.toolCalls === n,
      actual: record.metrics.toolCalls,
      expected: n,
      explanation: 'count',
      evidenceIds: [record.events[2]!.id],
    };
  },
});
test('collects async custom matcher results, diffs, negation and telemetry requirements', async () => {
  const run = await capture();
  await expect(run).not.toObserveCount(3);
  expect(findingsFor(run)[0]).toMatchObject({
    verdict: 'pass',
    expected: 3,
    actual: 2,
    evidenceIds: [run.events[2]!.id],
  });
  await expect(expect(run).toObserveCount(3)).rejects.toThrow('count');
  const plain = await runAgent(() => true, { input: null });
  expect(() => expect(plain).toObserveCount(0)).toThrow(InconclusiveError);
});
test('a matcher after `resolves` returns a promise, also for the compiler', async () => {
  // With a wrong return type, the type check fails on this line, not the test.
  const pending: Promise<void> = expect(capture()).resolves.toHaveCalledTool('missing');
  await expect(pending).rejects.toThrow('missing');
});
test('cancels hanging tools and preserves the final trace', async () => {
  const env = createEnvironment(),
    cancel = new AbortController();
  env.tools.mock('slow', () => new Promise(() => {}));
  env.tools.mock('fast', true);
  const work = runAgent(parallel, { input: 'wait', signal: cancel.signal }, env);
  await new Promise((r) => setTimeout(r, 5));
  cancel.abort('stopped');
  await expect(work).rejects.toMatchObject({
    execution: {
      status: 'cancelled',
      events: expect.arrayContaining([expect.objectContaining({ type: 'tool.cancelled' })]),
    },
  });
});
test('rejects invalid metadata, tampering, references, event payloads, and versions', async () => {
  const execution = await capture();
  for (const mutate of [
    (r: any) => (r.schemaVersion = 1),
    (r: any) => (r.status = 'bad'),
    (r: any) => (r.provenance.framework = null),
    (r: any) => (r.provenance.source = 'live'),
    (r: any) => (r.metrics.tokens = 0),
    (r: any) => (r.coverage.models = 'partial'),
    (r: any) => (r.events[2].id = r.events[0].id),
    (r: any) => (r.events[2].parentId = 'future'),
    (r: any) => (r.events[3].operationId = 'other'),
    (r: any) => (r.events[2].type = 'agent.unknown'),
    (r: any) => delete r.events[2].input,
    (r: any) => (r.events[2].sequence = 1),
    (r: any) => (r.startedAt = 'tomorrow'),
    (r: any) => (r.events[2].timestamp = '2000-01-01T00:00:00.000Z'),
    (r: any) => (r.events[2].extra = 1),
    (r: any) => (r.output = 'forged'),
  ]) {
    const raw = structuredClone(execution);
    mutate(raw);
    expect(() => validateExecution(raw)).toThrow();
  }
});
test('writes once, redacts sensitive evidence and replays without invoking the agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'circuit-artifacts-')),
    path = join(dir, 'trial.jsonl');
  let calls = 0;
  try {
    const run = await runAgent(
      () => {
        calls++;
        return {
          privateNote: 'sensitive',
          access_token: 'sensitive',
          text: 'Bearer sensitive',
          more: 'password=sensitive',
        };
      },
      { input: 'hello' },
    );
    await saveExecution(run, path, { keys: ['privateNote'] });
    await expect(saveExecution(run, path)).rejects.toThrow('EEXIST');
    expect(await readFile(path, 'utf8')).not.toContain('sensitive');
    const record = await loadExecution(path);
    await replay(record, (r) => {
      expect(r.mode).toBe('replay');
      expect(r.provenance.replayOf).toBe(run.id);
      expect(Object.isFrozen(r.output)).toBe(true);
    });
    expect(calls).toBe(1);
    expect(record.mode).toBe('mock');
    expect(redact({ stack: 'Error: hidden text' }, { secrets: ['hidden'] })).toEqual({
      stack: 'Error: [REDACTED] text',
    });
    await writeFile(path, '{bad');
    await expect(loadExecution(path)).rejects.toThrow('record 1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
