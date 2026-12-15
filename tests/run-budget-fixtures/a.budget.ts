import { appendFile } from 'node:fs/promises';
import { test } from '../../src/index.js';

test('race A', async ({ run }) => {
  await run(
    {
      name: 'race',
      capabilities: { tools: 'unavailable', models: 'complete', live: true },
      async execute(_, ctx) {
        await ctx.callModel(null, async () => {
          await appendFile(process.env.BUDGET_RACE_FILE!, 'call\n');
          await new Promise((resolve) => setTimeout(resolve, 150));
          return {
            result: { type: 'text', text: 'ok' },
            usage: { cost: 0, source: 'provider' },
          };
        });
      },
    },
    { input: null },
  );
});
