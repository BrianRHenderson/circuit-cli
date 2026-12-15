import { defineConfig } from '../../src/config.js';
export default defineConfig({
  include: ['tests/run-budget-fixtures/a.budget.ts', 'tests/run-budget-fixtures/b.budget.ts'],
  runBudget: { modelCalls: 1 },
  artifacts: 'never',
  reporters: ['json'],
  mode: 'live',
});
