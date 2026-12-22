// How worker settings reach a Vitest worker: Vitest hands them over itself. An environment variable
// would also reach every process that an agent starts, and the settings hold `redaction.secrets`.
import { inject, type ProvidedContext } from 'vitest';
import type { Vitest } from 'vitest/node';
import type { WorkerSettings } from '../worker-settings.js';

// Cast here rather than augmenting Vitest's `ProvidedContext`, so the published types don't change for consumers.
const key = 'circuitSettings' as keyof ProvidedContext;

/** Test files that start after this call get these settings, in every project. */
export function provideSettings(vitest: Vitest, settings: WorkerSettings) {
  vitest.provide(key, JSON.stringify(settings) as never);
}

/** The settings of the current worker. Empty when Vitest runs without the CLI. */
export function workerSettings(): WorkerSettings {
  return JSON.parse((inject(key) as string | undefined) ?? '{}');
}
