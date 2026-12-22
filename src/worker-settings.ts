import type { CircuitConfig } from './config.js';
import type { Metadata } from './records.js';
import type { BudgetEndpoint } from './run-budget-ipc.js';

/** JSON passed from the CLI to test workers in CIRCUIT_SETTINGS. */
export interface WorkerSettings {
  /** The folder that test IDs are relative to. Unset when Vitest runs without the CLI. */
  root?: string;
  project?: CircuitConfig;
  cli?: CircuitConfig;
  metadata?: Partial<Metadata>;
  runBudgetEndpoint?: BudgetEndpoint;
  selection?: Record<string, { id: string; fixtureHash: string | null }>;
}
