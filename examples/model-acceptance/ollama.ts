// The live model: Ollama's OpenAI-compatible endpoint, or any other server that has one.
import type { OpenAILike } from 'circuit-cli/openai';

export const sampling = { temperature: 0 };

/** As much of an OpenAI client as the application uses. Its `wrapOpenAI` reads what comes back. */
export function ollama(url = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434'): OpenAILike {
  async function create(params: object, { signal }: { signal?: AbortSignal } = {}) {
    const response = await fetch(url + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
    // With the status, Circuit can tell an outage, which it retries, from a refused request.
    if (!response.ok)
      throw Object.assign(Error(`The model server answered HTTP ${response.status}.`), { status: response.status });
    return response.json();
  }
  return { chat: { completions: { create } } };
}
