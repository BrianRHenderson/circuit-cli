import { defineAdapter, defineModelCall, expect, test } from 'circuit-cli';

type Request = { claim: string };
type Verdict = { supported: boolean };
type Verify = (request: Request) => Promise<Verdict>;

// Application code knows only its own provider and persistence interfaces.
async function review(claim: string, verify: Verify, save: (value: Verdict) => void) {
  const verdict = await verify({ claim });
  save(verdict);
  return verdict;
}

// Two clients that answer in the shape of their own service. They are local stand-ins, so this example
// never needs credentials.
const answer = (claim: string) => (claim === 'Used SQL' ? 'yes' : 'no');
const metered = { ask: async (question: string) => ({ answer: answer(question), tokensUsed: 3 }) };
const unmetered = { generate: async (body: { prompt: string }) => ({ choices: [{ content: answer(body.prompt) }] }) };

// The only code that knows a provider: it turns the reply into text, with usage when the service reports it.
type Complete = (prompt: string) => Promise<{ text: string; usage?: { tokens: number } }>;
const providers: Record<string, Complete> = {
  async metered(prompt) {
    const reply = await metered.ask(prompt);
    return { text: reply.answer, usage: { tokens: reply.tokensUsed } };
  },
  async unmetered(prompt) {
    const reply = await unmetered.generate({ prompt });
    return { text: reply.choices[0]!.content };
  },
};

function worker(complete: Complete, save: (value: Verdict) => void) {
  const verification = defineModelCall({
    name: 'verify',
    prompt: ({ claim }: Request) => claim,
    call: (prompt) => complete(String(prompt)),
    parse(text): Verdict {
      if (text !== 'yes' && text !== 'no') throw Error('Expected yes or no');
      return { supported: text === 'yes' };
    },
  });
  return defineAdapter<string, Verdict>({
    name: 'review',
    capabilities: { models: 'complete', tools: 'unavailable', live: true },
    execute(claim, ctx) {
      return review(claim, verification.bind(ctx), save);
    },
  });
}

for (const [name, complete] of Object.entries(providers))
  for (const mode of ['mock', 'live'] as const) {
    test(`persists a verdict with the ${name} provider in ${mode} mode`, { mode }, async ({ model, run }) => {
      let saved: Verdict | null = null;
      // The provider would say yes, so a saved no shows that mock mode didn't call it.
      if (mode === 'mock') model.respondWithText('no');
      const result = await run(
        worker(complete, (value) => {
          saved = value;
        }),
        {
          input: 'Used SQL',
          state: () => ({ saved }),
        },
      );
      expect(result).toHaveState('saved', { supported: mode === 'live' });
      expect(result.metrics.modelCalls).toBe(1);
      // Usage that a provider doesn't report is null, not 0.
      if (mode === 'live') expect(result.metrics.tokens).toBe(name === 'metered' ? 3 : null);
    });
  }

test('a returned verdict can hide a dropped write', { mode: 'mock' }, async ({ model, run }) => {
  model.respondWithText('yes');
  const store = new Map<string, Verdict>();
  const result = await run(
    worker(providers.metered!, () => {}),
    {
      input: 'Used SQL',
      state: () => ({ saved: store.get('Used SQL') ?? null }),
    },
  );
  expect(result.output.supported).toBe(true);
  expect(result).toHaveState('saved', null);
});
