import { describe, expect, it, vi } from 'vitest';
import { createStructuredModel } from '../src/index.js';

describe('createStructuredModel', () => {
  it('reports a slow model without calling it an evaluator', async () => {
    const fetch: typeof globalThis.fetch = (_url, init) =>
      new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const model = createStructuredModel({ provider: 'openai', model: 'm', apiKey: 'k', timeout: 20, fetch });
    await expect(model({ system: 's', user: 'u', schema: {}, schemaName: 'judge_cases' })).rejects.toThrow(
      /^Model request timed out after 20 ms\. Raise its timeout option\.$/,
    );
  });

  it('sends the prompt schema to the named provider with the environment key', async () => {
    const bodies: any[] = [];
    const headers: Record<string, string>[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      expect(url).toBe('https://api.anthropic.com/v1/messages');
      bodies.push(JSON.parse(String(init?.body)));
      headers.push(init?.headers as Record<string, string>);
      return Response.json({
        model: 'claude-x',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{"variants":[]}' }],
      });
    };
    const schema = { type: 'object', properties: {} };
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    try {
      const model = createStructuredModel({ provider: 'claude', model: 'claude-x', fetch });
      const reply = await model({ system: 's', user: 'u', schema, schemaName: 'judge_cases' });
      expect(reply).toEqual({ model: 'claude-x', text: '{"variants":[]}' });
      expect(bodies[0].output_config.format.schema).toEqual(schema);
      expect(headers[0]!['x-api-key']).toBe('test-key');
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv('OPENAI_API_KEY', '');
    try {
      expect(() => createStructuredModel({ provider: 'chatgpt', model: 'gpt' })).toThrow(/Set OPENAI_API_KEY/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
