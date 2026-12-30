import { defineConfig } from 'circuit-cli/config';

export default defineConfig({
  include: ['*.circuit.test.ts'],
  // Only accept.ts sets this, and only with --live.
  allowLive: Boolean(process.env.ACCEPTANCE_MODEL),
  strictScripts: true,
  // One local model answers one request at a time.
  fileConcurrency: 1,
  budget: { modelCalls: 4 },
  // For each model, because each has a run of its own. 39 live calls are expected.
  runBudget: { modelCalls: 120 },
});
