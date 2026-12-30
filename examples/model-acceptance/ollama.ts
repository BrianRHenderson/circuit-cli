// The live model: Ollama's OpenAI-compatible endpoint, or any other server that has one.
import type { Environment } from 'circuit-cli';
import type { Room } from './roomie.js';

type ModelProvider = Parameters<Environment['model']['connect']>[0];

export const sampling = { temperature: 0 };

/** Sends each choice to `model`. The reply keeps the name that the server gives itself, if it gives one. */
export function ollama(model: string, url = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434'): ModelProvider {
  return async (input, signal) => {
    const { instructions, ...choice } = input as { instructions: string; options: Room[] };
    const names = choice.options.map(({ name }) => name);
    const schema = { type: 'object', properties: { room: { enum: names } }, required: ['room'] };
    const response = await fetch(url + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        ...sampling,
        messages: [
          { role: 'system', content: instructions },
          { role: 'user', content: JSON.stringify(choice) },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'choice', schema } },
      }),
      signal,
    });
    // With the status, Circuit can tell an outage, which it retries, from a refused request.
    if (!response.ok)
      throw Object.assign(Error(`The model server answered HTTP ${response.status}.`), { status: response.status });
    const reply = (await response.json()) as {
      model?: string;
      choices: { message: { content: string } }[];
      usage?: { prompt_tokens: number; completion_tokens: number };
    };
    return {
      result: { type: 'text', text: reply.choices[0]!.message.content },
      usage: {
        ...(reply.model && { model: reply.model }),
        ...(reply.usage && { inputTokens: reply.usage.prompt_tokens, outputTokens: reply.usage.completion_tokens }),
      },
    };
  };
}
