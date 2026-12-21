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

const verification = defineModelCall({
  name: 'verify',
  prompt: ({ claim }: Request) => claim,
  // Local stand-in for a live provider. This example never needs credentials.
  call: (prompt) => ({ text: prompt === 'Used SQL' ? 'yes' : 'no', usage: { tokens: 3 } }),
  parse(text): Verdict {
    if (text !== 'yes' && text !== 'no') throw Error('Expected yes or no');
    return { supported: text === 'yes' };
  },
});

function worker(save: (value: Verdict) => void) {
  return defineAdapter<string, Verdict>({
    name: 'review',
    capabilities: { models: 'complete', tools: 'unavailable', live: true },
    execute(claim, ctx) {
      return review(claim, verification.bind(ctx), save);
    },
  });
}

for (const mode of ['mock', 'live'] as const) {
  test('persists a verdict in ' + mode + ' mode', { mode }, async ({ model, run }) => {
    let saved: Verdict | null = null;
    if (mode === 'mock') model.respondWithText('no');
    const result = await run(
      worker((value) => {
        saved = value;
      }),
      {
        input: 'Used SQL',
        state: () => ({ saved }),
      },
    );
    expect(result).toHaveState('saved', { supported: mode === 'live' });
    expect(result.metrics.modelCalls).toBe(1);
    if (mode === 'live') expect(result.metrics.tokens).toBe(3);
  });
}

test('a returned verdict can hide a dropped write', { mode: 'mock' }, async ({ model, run }) => {
  model.respondWithText('yes');
  const store = new Map<string, Verdict>();
  const result = await run(
    worker(() => {}),
    {
      input: 'Used SQL',
      state: () => ({ saved: store.get('Used SQL') ?? null }),
    },
  );
  expect(result.output.supported).toBe(true);
  expect(result).toHaveState('saved', null);
});
