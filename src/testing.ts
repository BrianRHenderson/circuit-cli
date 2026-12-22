import { isDeepStrictEqual } from 'node:util';
import { createEnvironment, ExecutionError, runAgent, type Adapter, type Execution } from './core.js';
import { capabilitySchema, validateExecution, type Capabilities } from './records.js';
import { MAX_TIMER_MS } from './internal.js';

/** Each factory must return a fresh, offline adapter and fixture. */
export interface Scenario<I, O> {
  adapter: Adapter<I, O>;
  input: I;
  cleanup?: () => void | Promise<void>;
}
export interface CancellationScenario<I, O> extends Scenario<I, O> {
  /** Resolves when the adapter's own operation is in flight. */
  started: Promise<void>;
  /** Resolves only after the adapter has observed abort and cleaned up its operation. */
  cleaned: Promise<void>;
}
export interface BlockScenario<I, O> extends Scenario<I, O> {
  toolName: string;
  sideEffects: () => number;
}
export interface ParallelScenario<I, O> extends Scenario<I, O> {
  toolName: string;
  first: unknown;
  second: unknown;
}
export interface ModelScenario<I, O> extends Scenario<I, O> {
  /** The model's scripted text, for an adapter that parses it. Defaults to a plain sentence. */
  reply?: string;
}
export interface ConformanceFixtures<I, O> {
  /** Supplies declarations; scenario factories must declare the same capabilities. */
  createAdapter: () => Adapter<I, O>;
  cancellation?: () => CancellationScenario<I, O>;
  blockedTool?: () => BlockScenario<I, O>;
  parallelTools?: () => ParallelScenario<I, O>;
  modelUsage?: () => ModelScenario<I, O>;
  /** Maximum wait for each phase, in milliseconds. Defaults to 1000. */
  timeout?: number;
}
export interface ConformanceResult {
  scenario: string;
  /** `unverified`: declared, but these offline probes can't check it. */
  status: 'pass' | 'fail' | 'unverified' | 'unsupported';
  diagnostic: string;
}
const usage = { tokens: 17, cost: 0.125, source: 'provider' as const };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('deadline')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function execution(error: unknown): Execution | undefined {
  return error instanceof ExecutionError ? error.execution : undefined;
}
function valid(record: Execution | undefined): record is Execution {
  if (!record) return false;
  try {
    validateExecution(record);
    return true;
  } catch {
    return false;
  }
}

/** Runs offline probes. Diagnostics intentionally exclude fixture values and thrown errors. */
export async function checkAdapterConformance<I, O>(
  fixtures: ConformanceFixtures<I, O>,
): Promise<ConformanceResult[]> {
  const results: ConformanceResult[] = [];
  const timeout = fixtures.timeout ?? 1000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMER_MS)
    return [
      {
        scenario: 'configuration',
        status: 'fail',
        diagnostic: 'Invalid timeout.',
      },
    ];
  let caps: Capabilities;
  try {
    caps = capabilitySchema.parse(fixtures.createAdapter().capabilities);
  } catch {
    return [
      {
        scenario: 'capabilities',
        status: 'fail',
        diagnostic: 'Invalid adapter capabilities or factory.',
      },
    ];
  }
  const add = (scenario: string, status: ConformanceResult['status'], diagnostic: string) =>
    results.push({ scenario, status, diagnostic });
  async function probe<T extends Scenario<I, O>>(
    name: string,
    claimed: boolean,
    factory: (() => T) | undefined,
    check: (fixture: T) => Promise<string | undefined>,
  ) {
    if (!claimed) {
      add(name, 'unsupported', 'Capability is not declared.');
      return;
    }
    if (!factory) {
      add(name, 'fail', 'A fixture is required for this declared capability.');
      return;
    }
    let fixture: T | undefined;
    let diagnostic: string | undefined;
    try {
      fixture = factory();
      if (!isDeepStrictEqual(capabilitySchema.parse(fixture.adapter.capabilities), caps))
        diagnostic = 'Fixture capabilities differ from the declared capabilities.';
      else diagnostic = await check(fixture);
    } catch {
      diagnostic = 'Fixture failed or exceeded its deadline.';
    } finally {
      if (fixture?.cleanup) {
        try {
          await bounded(
            Promise.resolve().then(() => fixture!.cleanup!()),
            timeout,
          );
        } catch {
          diagnostic = 'Fixture cleanup failed or exceeded its deadline.';
        }
      }
    }
    add(name, diagnostic ? 'fail' : 'pass', diagnostic ?? 'Observed behavior matched the declaration.');
  }
  await probe('cancellation', caps.cancellation === true, fixtures.cancellation, async (f) => {
    const controller = new AbortController();
    const work = runAgent(
      f.adapter,
      { input: f.input, mode: 'mock', signal: controller.signal, timeout },
      createEnvironment(),
    ).then(() => undefined, execution);
    try {
      await bounded(f.started, timeout);
      controller.abort();
      const record = await bounded(work, timeout);
      try {
        await bounded(f.cleaned, timeout);
      } catch {
        return 'The adapter did not observe cancellation and clean up.';
      }
      if (!valid(record) || record.status !== 'cancelled')
        return 'Cancellation did not produce a valid cancelled execution.';
    } finally {
      controller.abort();
      await bounded(work, timeout).catch(() => undefined);
    }
  });
  await probe('blockedTool', caps.interceptTools === true, fixtures.blockedTool, async (f) => {
    const env = createEnvironment();
    env.tools.mock(f.toolName, () => {
      throw Error('Blocked handler ran');
    });
    env.tools.forbid(f.toolName);
    const record = await runAgent(f.adapter, { input: f.input, mode: 'mock', timeout }, env).catch(execution);
    if (f.sideEffects() !== 0) return 'Blocked tool caused an observable side effect.';
    if (!valid(record) || !record.events.some((e) => e.type === 'tool.blocked' && e.name === f.toolName))
      return 'Blocked tool was not recorded in a valid execution.';
  });
  await probe('parallelTools', caps.tools !== 'unavailable', fixtures.parallelTools, async (f) => {
    const env = createEnvironment(),
      first = deferred<void>(),
      second = deferred<void>(),
      arrived = deferred<void>();
    const seen: unknown[] = [];
    env.tools.mock(f.toolName, async (input: unknown) => {
      seen.push(input);
      if (seen.length === 2) arrived.resolve();
      if (isDeepStrictEqual(input, f.first)) {
        await first.promise;
        return 'first';
      }
      if (isDeepStrictEqual(input, f.second)) {
        await second.promise;
        return 'second';
      }
      throw Error('Unexpected input');
    });
    const work = runAgent(f.adapter, { input: f.input, mode: 'mock', timeout }, env).catch(execution);
    try {
      if (isDeepStrictEqual(f.first, f.second)) return 'Parallel fixture inputs must be distinct.';
      await bounded(arrived.promise, timeout);
      second.resolve();
      // Let the second call record its terminal event before releasing the first.
      await new Promise<void>((resolve) => setImmediate(resolve));
      first.resolve();
      const record = await bounded(work, timeout);
      if (!valid(record) || record.status !== 'completed')
        return 'Parallel calls did not produce a valid completed execution.';
      const requests = record.events
        .filter((e) => e.type === 'tool.requested')
        .filter((e) => e.name === f.toolName);
      const ends = record.events
        .filter((e) => e.type === 'tool.succeeded')
        .filter((e) => e.name === f.toolName);
      if (
        requests.length !== 2 ||
        ends.length !== 2 ||
        new Set(requests.map((e) => e.operationId)).size !== 2
      )
        return 'Parallel tool requests lack distinct operation IDs or terminal events.';
      const a = requests.find((e) => isDeepStrictEqual(e.input, f.first));
      const b = requests.find((e) => isDeepStrictEqual(e.input, f.second));
      if (!a || !b || ends[0]!.operationId !== b.operationId || ends[1]!.operationId !== a.operationId)
        return 'Parallel tool terminal events did not match requests in reverse completion order.';
    } finally {
      first.resolve();
      second.resolve();
      await bounded(work, timeout).catch(() => undefined);
    }
  });
  await probe(
    'modelUsage',
    caps.models !== 'unavailable' || (caps.usage !== undefined && caps.usage !== 'unavailable'),
    fixtures.modelUsage,
    async (f) => {
      const env = createEnvironment();
      env.model.respondWithText(f.reply ?? 'conformance response', usage);
      const record = await runAgent(f.adapter, { input: f.input, mode: 'mock', timeout }, env).catch(
        execution,
      );
      if (!valid(record) || record.status !== 'completed')
        return 'Model call did not produce a valid completed execution.';
      const responses = record.events.filter((e) => e.type === 'model.responded');
      if (responses.length !== 1) return 'Expected one recorded model response and its promised usage.';
      if (
        caps.usage &&
        caps.usage !== 'unavailable' &&
        (responses[0]!.usage.tokens !== usage.tokens ||
          responses[0]!.usage.cost !== usage.cost ||
          record.metrics.tokens !== usage.tokens ||
          record.metrics.cost !== usage.cost ||
          record.coverage.usage !== 'complete')
      )
        return 'Recorded usage does not match the known model usage.';
    },
  );
  for (const name of [
    'memory',
    'messages',
    'conversation',
    'streaming',
    'interceptModels',
    'live',
  ] as const) {
    const declared = caps[name] === true || caps[name] === 'complete' || caps[name] === 'partial';
    add(
      name,
      declared ? 'unverified' : 'unsupported',
      declared
        ? 'Declared capability cannot be verified by this offline helper. Verify it separately.'
        : 'Capability is not declared.',
    );
  }
  if (caps.tools === 'partial' || caps.models === 'partial' || caps.usage === 'partial')
    add(
      'partialCoverage',
      'unverified',
      'Passing probes do not establish complete coverage for partial declarations.',
    );
  return results;
}
