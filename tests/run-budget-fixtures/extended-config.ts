import { defineConfig } from '../../src/config.js';
export default defineConfig({
  include: ['tests/run-budget-fixtures/extended.budget.ts'],
  runBudget: { modelCalls: 0 },
  artifacts: 'never',
  reporters: ['json'],
});
