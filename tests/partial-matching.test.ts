import { describe, expect as vitestExpect, test } from 'vitest';
import {
  createEnvironment,
  dataset,
  defineAdapter,
  expect,
  findingsFor,
  runAgent,
  type Execution,
} from '../src/index.js';
import { describeExpected } from '../src/asymmetric.js';
import { assertionScope } from '../src/matchers.js';

const saver = defineAdapter({
  name: 'saver',
  capabilities: { tools: 'complete', models: 'complete' },
  execute: (_: null, { callTool }) => callTool('save', { id: 'c1a7', tags: ['new', 'paid'], total: 12.5 }),
});
async function saved(): Promise<Execution> {
  const env = createEnvironment();
  env.tools.mock('save', { ok: true, savedAt: '2026-12-22' });
  return runAgent(saver, { input: null }, env);
}
const lastFinding = (record: Execution) => findingsFor(record).at(-1)!;

describe('Vitest matchers inside expected values', () => {
  test('match in tool arguments and results', async () => {
    const record = await saved();
    expect(record).toHaveCalledToolWith('save', { id: vitestExpect.any(String) });
    expect(record).toHaveCalledToolWith('save', { tags: vitestExpect.arrayContaining(['paid']) });
    expect(record).toHaveCalledToolWith('save', { tags: ['new', vitestExpect.stringMatching(/^p/)] });
    expect(record).toHaveCalledToolWith('save', vitestExpect.objectContaining({ total: vitestExpect.closeTo(12.5) }));
    expect(record).toHaveToolResult('save', { savedAt: vitestExpect.stringContaining('2026') });
  });

  test('fail when the value differs or the key is missing', async () => {
    const record = await saved();
    expect(record).not.toHaveCalledToolWith('save', { id: vitestExpect.any(Number) });
    expect(record).not.toHaveCalledToolWith('save', { missing: vitestExpect.anything() });
  });

  test('match in toHaveState, inside an object or as the whole value', async () => {
    const record = await runAgent((n: number) => n, { input: 1, state: () => ({ order: { id: 'c1a7' } }) });
    expect(record).toHaveState('order', { id: vitestExpect.any(String) });
    expect(record).toHaveState('order', vitestExpect.objectContaining({ id: 'c1a7' }));
    expect(record).not.toHaveState('order', { id: vitestExpect.any(Number) });
    expect(record).not.toHaveState('order', vitestExpect.any(String));
  });

  test('are stored in the finding as text', async () => {
    const record = await saved();
    vitestExpect(() =>
      expect(record).toHaveCalledToolWith('save', { id: vitestExpect.any(Number), total: 12.5 }),
    ).toThrow('Any<Number>');
    vitestExpect(lastFinding(record)).toMatchObject({
      verdict: 'fail',
      expected: { id: 'Any<Number>', total: 12.5 },
    });
    expect(record).toHaveCalledToolWith('save', vitestExpect.objectContaining({ id: 'c1a7' }));
    vitestExpect(lastFinding(record).expected).toBe('ObjectContaining {"id": "c1a7"}');
  });

  test('leave other expected values alone, including ones evidence refuses', async () => {
    const plain = { a: [1, { b: null }] };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    vitestExpect(describeExpected(plain, String)).toBe(plain);
    vitestExpect(describeExpected(cycle, String)).toBe(cycle);
    const record = await saved();
    vitestExpect(() => expect(record).toHaveCalledToolWith('save', { id: undefined })).toThrow('$.expected.id');
  });
});

describe('redaction inside matchers', () => {
  const login = { user: 'ada', password: 'hunter3', pin: '4921', note: 'code zebra-42' };
  const redaction = { keys: ['pin'], secrets: ['zebra-42'] };
  const agent = defineAdapter({
    name: 'login',
    capabilities: { tools: 'complete', models: 'complete' },
    execute: (_: null, { callTool }) => callTool('login', { logins: [login] }),
  });
  async function loggedIn() {
    const env = createEnvironment();
    env.tools.mock('login', {});
    return runAgent(agent, { input: null }, env);
  }
  /** Fails a negated check on `expected`, and returns the message and the stored text. */
  async function described(expected: unknown) {
    const record = await loggedIn();
    let message = '';
    assertionScope.run({ findings: [], redaction }, () => {
      try {
        expect(record).not.toHaveCalledToolWith('login', expected);
      } catch (error) {
        message = (error as Error).message;
      }
    });
    return { message, stored: JSON.stringify(lastFinding(record).expected) };
  }

  test('covers built-in keys, configured keys and secrets, however deeply nested', async () => {
    const matcher = vitestExpect.objectContaining({
      logins: vitestExpect.arrayContaining([
        vitestExpect.objectContaining({
          password: 'hunter3',
          pin: '4921',
          note: vitestExpect.stringContaining('zebra-42'),
          user: vitestExpect.anything(),
        }),
        vitestExpect.objectContaining({ note: vitestExpect.stringMatching('zebra-42') }),
      ]),
    });
    const { message, stored } = await described(matcher);
    for (const text of [message, stored]) {
      vitestExpect(text).toContain('[REDACTED]');
      vitestExpect(text).not.toMatch(/hunter3|4921|zebra/);
    }
    // The test's own matcher is untouched.
    vitestExpect(matcher.asymmetricMatch({ logins: [login] })).toBe(true);
  });

  test('keeps inverse matchers, patterns, dates, types and schemas readable', async () => {
    const schema = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } };
    const { stored } = await described({
      logins: [
        {
          ...login,
          password: vitestExpect.not.stringContaining('x'),
          user: vitestExpect.stringMatching(/^a/),
          pin: vitestExpect.any(String),
          note: vitestExpect.not.objectContaining({ password: 'hunter3' }),
          day: vitestExpect.not.schemaMatching(schema),
        },
      ],
    });
    vitestExpect(stored).toContain('StringMatching /^a/');
    vitestExpect(stored).toContain('ObjectNotContaining');
    vitestExpect(stored).toContain('SchemaNotMatching');
    vitestExpect(stored).not.toContain('hunter3');
    const dated = await described({ logins: [vitestExpect.objectContaining({ user: 'ada', at: new Date(0) })] });
    vitestExpect(dated.stored).toContain('1970-01-01');
    const typed = await described({ logins: [vitestExpect.objectContaining({ user: vitestExpect.any(String) })] });
    vitestExpect(typed.stored).toContain('Any<String>');
  });
});

test.each([
  ['object', {}],
  ['function', () => {}],
])('a schema matcher does not print the input its validator reported (%s schema)', async (_, base) => {
  const validate = (value: unknown) => ({ issues: [{ message: 'Invalid login', input: value, password: 'hunter3' }] });
  const schema = Object.assign(base, { '~standard': { version: 1, vendor: 'test', validate } });
  const record = await saved();
  const nested = { id: vitestExpect.not.schemaMatching(schema) };
  expect(record).toHaveCalledToolWith('save', vitestExpect.objectContaining(nested));
  vitestExpect(lastFinding(record).expected).toBe('ObjectContaining {"id": SchemaNotMatching}');
  const check = () => expect(record).toHaveCalledToolWith('save', vitestExpect.schemaMatching(schema));
  vitestExpect(check).toThrow(/Expected "SchemaMatching"/);
  vitestExpect(lastFinding(record).expected).toBe('SchemaMatching');
});

describe('JSON Schema formats', () => {
  const schema = {
    type: 'object',
    properties: { email: { type: 'string', format: 'email' }, at: { type: 'string', format: 'date-time' } },
  };
  test('are checked by toMatchSchema', () => {
    expect({ email: 'ada@example.com', at: '2026-12-22T05:00:00Z' }).toMatchSchema(schema);
    vitestExpect(() => expect({ email: 'ada' }).toMatchSchema(schema)).toThrow('must match format "email"');
  });
  test('are checked in datasets', () => {
    vitestExpect(dataset([{ id: 'a', email: 'ada@example.com' }], schema)).toHaveLength(1);
    vitestExpect(() => dataset([{ id: 'a', email: 'ada' }], schema)).toThrow('must match format "email"');
  });
  test('an unknown format is still an error', () => {
    vitestExpect(() => expect('x').toMatchSchema({ type: 'string', format: 'emial' })).toThrow('unknown format');
  });
});
