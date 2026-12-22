import { describe, expect as vitestExpect, test } from 'vitest';
import { defineAdapter, defineMatcher, expect, InconclusiveError, runAgent } from '../src/index.js';
import { explainGap } from '../src/inconclusive-message.js';

describe('inconclusive messages', () => {
  test('a plain function says why and how to fix it', async () => {
    const record = await runAgent(async (s: string) => s, { input: 'x' });
    let message = '';
    try {
      expect(record).not.toHaveCalledTool('issueRefund');
    } catch (error) {
      vitestExpect(error).toBeInstanceOf(InconclusiveError);
      message = (error as Error).message;
    }
    vitestExpect(message).toBe(
      [
        `INCONCLUSIVE: Can't prove that "tool issueRefund to have been called" is false: this agent is a plain function, so Circuit can't see its tool calls.`,
        '  Wrap it with defineAdapter and route tool calls through context.callTool.',
        '  https://brianrhenderson.github.io/circuit-cli/guide/running-agents#adapters',
      ].join('\n'),
    );
  });

  test('a partial adapter is named, with its declaration', async () => {
    const agent = defineAdapter({
      name: 'half-seen',
      capabilities: { tools: 'partial', models: 'unavailable' },
      execute: () => 'ok',
    });
    const record = await runAgent(agent, { input: null });
    vitestExpect(() => expect(record).toHaveUsedOnlyTools([])).toThrow(
      `Can't prove "allowed tools": adapter "half-seen" declares tools: 'partial'`,
    );
  });

  test('missing usage points at scripted usage', () => {
    vitestExpect(explainGap({ kind: 'usage', metric: 'tokens' }, 'tokens at most 10', false)).toContain(
      'reported no token usage',
    );
  });

  test('redaction is its own reason', () => {
    vitestExpect(explainGap({ kind: 'redacted' }, 'read arguments', true)).toMatch(
      /^Can't prove that "read arguments" is false: the record is redacted/,
    );
  });

  test("a malformed gap from a custom matcher keeps the matcher's own message", async () => {
    defineMatcher('toHaveBogusGap', {
      check: () => ({ pass: null, explanation: 'bogus claim', expected: 1, actual: 2, gap: { kind: 'nope' } as never }),
    });
    vitestExpect(explainGap({ kind: 'nope' }, 'x', false)).toBeUndefined();
    const record = await runAgent(async (s: string) => s, { input: 'x' });
    let message = '';
    try {
      (expect(record) as unknown as { toHaveBogusGap(): void }).toHaveBogusGap();
    } catch (error) {
      vitestExpect(error).toBeInstanceOf(InconclusiveError);
      message = (error as Error).message;
    }
    vitestExpect(message).toContain('bogus claim');
    vitestExpect(message).not.toContain("Can't prove");
  });

  test('toSatisfy cannot be redefined', () => {
    vitestExpect(() =>
      defineMatcher('toSatisfy', { check: () => ({ pass: true, explanation: '', expected: 0, actual: 0 }) }),
    ).toThrow('Cannot replace built-in matcher toSatisfy');
  });

  test('a redacted record with partial tool coverage blames the coverage, not the redaction', async () => {
    const partial = defineAdapter({
      name: 'half-seen',
      capabilities: { tools: 'partial', models: 'unavailable' },
      execute: () => 'ok',
    });
    const full = defineAdapter({
      name: 'all-seen',
      capabilities: { tools: 'complete', models: 'unavailable' },
      execute: () => 'ok',
    });
    const redacted = async (agent: typeof partial) => {
      const record = await runAgent(agent, { input: null });
      return { ...record, provenance: { ...record.provenance, redacted: true } };
    };
    const partialRecord = await redacted(partial);
    vitestExpect(() => expect(partialRecord).toHaveCalledToolWith('x', {})).toThrow(/declares tools: 'partial'/);
    const fullRecord = await redacted(full);
    vitestExpect(() => expect(fullRecord).toHaveCalledToolWith('x', {})).toThrow(/the record is redacted/);
  });
});
