import type { Environment } from '../controllers.js';
import type { Faults } from './faults.js';
import type { EventRecorder } from './recorder.js';

/** What the tool and model calls of one execution share. */
export interface CallScope {
  readonly env: Environment;
  readonly signal: AbortSignal;
  readonly recorder: EventRecorder;
  readonly faults: Faults;
  mode: 'mock' | 'live';
}
