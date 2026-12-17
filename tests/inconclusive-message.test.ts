import { describe, expect as vitestExpect, test } from 'vitest';
import { defineAdapter, expect, InconclusiveError, runAgent } from '../src/index.js';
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
        `INCONCLUSIVE: Can't prove "not tool issueRefund to have been called": this agent is a plain function, so Circuit can't see its tool calls.`,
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
      /^Can't prove "not read arguments": the record is redacted/,
    );
  });
});
