import type { CircuitConfig } from './config.js';
import type { Metadata } from './records.js';
import type { BudgetEndpoint } from './run-budget-ipc.js';

/** What the CLI tells test workers. It travels as JSON, so a function in the config is left out. */
export interface WorkerSettings {
  /** The folder that test IDs are relative to. Unset when Vitest runs without the CLI. */
  root?: string;
  project?: CircuitConfig;
  cli?: CircuitConfig;
  metadata?: Partial<Metadata>;
  runBudgetEndpoint?: BudgetEndpoint;
  selection?: Record<string, { id: string; fixtureHash: string | null }>;
}
