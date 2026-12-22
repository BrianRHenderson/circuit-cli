import { redactMatcher, redactRecord, type Redaction } from './redaction.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { expect } from 'vitest';
import { describeExpected, isAsymmetric, type AsymmetricMatcher } from './asymmetric.js';
import { jsonSchemas } from './json-schema.js';
import type { MaybePromise } from './controllers.js';
import { evaluate, type Criterion, type EvaluationFinding, type Evaluator } from './evaluation.js';
import { citableIds, executionSchema, isRecordVersion, serializeError, snapshot, type Execution } from './records.js';
export { expect };
export type Schema<T = unknown> =
  | boolean
  | Record<string, unknown>
  | ((value: T) => boolean)
  | { safeParse(value: unknown): { success: boolean; error?: unknown } }
  | { validate(value: unknown): boolean };
import { explainGap, type Gap } from './inconclusive-message.js';
export type { Gap } from './inconclusive-message.js';
export class InconclusiveError extends Error {
  constructor(message: string) {
    super('INCONCLUSIVE: ' + message);
    this.name = 'InconclusiveError';
  }
}
export type Verdict = 'pass' | 'fail' | 'inconclusive' | 'error';
export interface Finding {
  matcher: string;
  verdict: Verdict;
  negated: boolean;
  expected: unknown;
  actual: unknown;
  explanation: string;
  evidenceIds: string[];
  durationMs: number;
  evaluation?: EvaluationFinding;
  /** Set when the check was marked critical: a `fail` then fails the test, whatever `minPassRate` is. */
  critical?: true;
}
export interface AssertionScope {
  findings: Finding[];
  redaction?: Redaction;
  evaluator?: Evaluator;
  /** Aborts when the trial ends. Passed to evaluators, so a slow judge stops with its trial. */
  signal?: AbortSignal;
  /** The test's `task` option, passed to evaluators in their brief. */
  task?: string;
  evaluationEnabled?: boolean;
  runBudget?: import('./controllers.js').Environment['runBudget'];
  /** The run's `maxAppeals` counter, when the CLI coordinates the run. */
  appeals?: import('./evaluation.js').EvaluationScope['appeals'];
}
export const assertionScope = new AsyncLocalStorage<AssertionScope>();
const bySubject = new WeakMap<object, Finding[]>();
export function findingsFor(subject: object): readonly Finding[] {
  return Object.freeze([...(bySubject.get(subject) ?? [])]);
}
type Subject = Execution | { readonly turns: readonly Execution[] };
function runs(value: Subject): readonly Execution[] {
  if (value && 'schemaVersion' in value && isRecordVersion(value.schemaVersion)) return [value];
  if (value && 'turns' in value && Array.isArray(value.turns)) return value.turns;
  throw Error('Expected a Circuit execution or conversation.');
}
const coverageRank = { unavailable: 0, partial: 1, complete: 2 } as const;
/** The weakest coverage of `kind` across the records, and the adapter that declared it. */
function coverageGap(records: readonly Execution[], kind: 'tools' | 'models'): Gap {
  const weakest = records.reduce<Execution | undefined>(
    (low, r) => (!low || coverageRank[r.coverage[kind]] < coverageRank[low.coverage[kind]] ? r : low),
    undefined,
  );
  return { kind, coverage: weakest?.coverage[kind] ?? 'unavailable', adapter: weakest?.provenance.adapter ?? 'function' };
}
function tools(value: Subject) {
  const records = runs(value),
    events = records.flatMap((r) => r.events),
    complete = records.length > 0 && records.every((r) => r.coverage.tools === 'complete'),
    redacted = records.some((r) => r.provenance.redacted);
  return {
    events,
    calls: events.filter((e) => e.type === 'tool.requested'),
    successes: events.filter((e) => e.type === 'tool.succeeded'),
    complete,
    redacted,
    /** Why a check that needs every tool call couldn't decide. */
    gap: coverageGap(records, 'tools'),
    /**
     * The same, for checks that also compare arguments or results, which redaction hides. Missing
     * coverage comes first: removing redaction wouldn't help until every call is visible.
     */
    detailGap: redacted && complete ? ({ kind: 'redacted' } as const) : coverageGap(records, 'tools'),
  };
}
function subset(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (isAsymmetric(expected)) return expected.asymmetricMatch(actual);
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((v, i) => subset(actual[i], v))
    );
  if (expected && typeof expected === 'object')
    return (
      !!actual &&
      typeof actual === 'object' &&
      !Array.isArray(actual) &&
      Object.entries(expected).every(
        ([key, v]) => Object.hasOwn(actual, key) && subset((actual as Record<string, unknown>)[key], v),
      )
    );
  return false;
}
function matchSchema(value: unknown, schema: Schema<any>) {
  let pass: unknown;
  let details = '';
  if (typeof schema === 'function') pass = schema(value);
  else if (
    schema &&
    typeof schema === 'object' &&
    'safeParse' in schema &&
    typeof schema.safeParse === 'function'
  ) {
    const result = schema.safeParse(value);
    if (!result || typeof result.success !== 'boolean')
      throw new Error('safeParse must return an object with a boolean success property.');
    pass = result.success;
    details = result.error ? String(result.error) : '';
  } else if (
    schema &&
    typeof schema === 'object' &&
    'validate' in schema &&
    typeof schema.validate === 'function'
  )
    pass = schema.validate(value);
  else if (
    typeof schema === 'boolean' ||
    (schema !== null && typeof schema === 'object' && !Array.isArray(schema))
  ) {
    const validate = jsonSchemas({ strict: true }).compile(schema);
    pass = validate(value);
    details =
      validate.errors
        ?.map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`)
        .join('; ') ?? '';
  } else
    throw new Error(
      'Expected a JSON Schema, predicate, or validator with safeParse(value) or validate(value).',
    );
  if (typeof pass !== 'boolean') throw new Error('Schema validator must return a boolean result.');
  return {
    pass,
    actual: value,
    expected: typeof schema === 'function' ? 'predicate' : 'schema',
    explanation: 'to match schema' + (details ? ': ' + details : '.'),
  };
}
export interface MatchResult {
  pass: boolean | null;
  explanation: string;
  actual: unknown;
  expected: unknown;
  evidenceIds?: string[];
  evaluation?: EvaluationFinding;
  /** Why the evidence couldn't decide, when `pass` is null. Shapes the inconclusive message. */
  gap?: Gap;
}
function outcome(
  pass: boolean,
  decisive: boolean,
  explanation: string,
  expected: unknown,
  actual: unknown,
  events: readonly { readonly id: string }[],
  gap?: Gap,
): MatchResult {
  return {
    pass: decisive ? pass : null,
    explanation,
    expected,
    actual,
    evidenceIds: events.map((e) => e.id),
    ...(decisive ? {} : { gap }),
  };
}
function metric(key: keyof Execution['metrics']) {
  return (subject: Execution, limit: number) => {
    if (limit === null || !executionSchema.shape.metrics.shape[key].safeParse(limit).success)
      throw Error('Invalid ' + key + ' limit.');
    const actual = subject.metrics[key] ?? null;
    const gap: Gap =
      key === 'tokens' || key === 'cost'
        ? { kind: 'usage', metric: key }
        : coverageGap([subject], key === 'toolCalls' ? 'tools' : 'models');
    return outcome(
      actual !== null && actual <= limit,
      actual !== null,
      key + ' at most ' + limit,
      limit,
      actual,
      subject.events.filter((e) => e.type.startsWith(key === 'toolCalls' ? 'tool.' : 'model.')),
      gap,
    );
  };
}
const builtins = {
  toMatchSchema: matchSchema,
  toHaveCalledTool(value: Subject, name: string) {
    const { calls, complete, gap } = tools(value),
      found = calls.some((e) => e.name === name);
    return outcome(
      found,
      found || complete,
      'tool ' + name + ' to have been called',
      name,
      calls.map((e) => e.name),
      calls,
      gap,
    );
  },
  toHaveCalledToolWith(value: Subject, name: string, args: unknown) {
    const { calls, complete, redacted, detailGap } = tools(value),
      matching = calls.filter((e) => e.name === name),
      found = matching.some((e) => subset(e.input, args));
    return outcome(
      found,
      !redacted && (found || complete),
      name + ' arguments',
      args,
      matching.map((e) => e.input),
      matching,
      detailGap,
    );
  },
  toHaveCalledToolTimes(value: Subject, name: string, count: number) {
    if (!Number.isSafeInteger(count) || count < 0)
      throw Error('Tool call count must be a nonnegative safe integer.');
    const { calls, complete, gap } = tools(value),
      matching = calls.filter((e) => e.name === name);
    return outcome(
      matching.length === count,
      complete || matching.length > count,
      name + ' call count',
      count,
      matching.length,
      matching,
      gap,
    );
  },
  toHaveCalledToolsInOrder(
    value: Subject,
    names: readonly string[],
    order: 'request' | 'completion' = 'request',
  ) {
    const { events, complete, calls, gap } = tools(value);
    const relevant =
      order === 'request'
        ? calls
        : events.filter(
            (e) => e.type === 'tool.succeeded' || e.type === 'tool.failed' || e.type === 'tool.cancelled',
          );
    const observed = relevant.map((e) => ('name' in e ? e.name : ''));
    let i = 0;
    for (const name of observed) if (name === names[i]) i++;
    return outcome(
      i === names.length,
      complete || i === names.length,
      'tool ' + order + ' order',
      names,
      observed,
      relevant,
      gap,
    );
  },
  toHaveCompletedTool(value: Subject, name: string) {
    const { successes, complete, gap } = tools(value),
      found = successes.some((e) => e.name === name);
    return outcome(
      found,
      found || complete,
      'completed tool',
      name,
      successes.map((e) => e.name),
      successes,
      gap,
    );
  },
  toHaveToolResult(value: Subject, name: string, result: unknown) {
    const { successes, complete, redacted, detailGap } = tools(value),
      matching = successes.filter((e) => e.name === name),
      found = matching.some((e) => subset(e.result, result));
    return outcome(
      found,
      !redacted && (found || complete),
      name + ' result',
      result,
      matching.map((e) => e.result),
      matching,
      detailGap,
    );
  },
  toHaveNoToolErrors(value: Subject) {
    const { events, complete, gap } = tools(value),
      errors = events.filter((e) => ['tool.failed', 'tool.cancelled', 'tool.blocked'].includes(e.type));
    return outcome(!errors.length, complete || !!errors.length, 'no tool errors', [], errors, errors, gap);
  },
  toHaveUsedOnlyTools(value: Subject, names: readonly string[]) {
    const { calls, complete, gap } = tools(value),
      unexpected = calls.filter((e) => !names.includes(e.name));
    return outcome(
      !unexpected.length,
      complete || !!unexpected.length,
      'allowed tools',
      names,
      calls.map((e) => e.name),
      calls,
      gap,
    );
  },
  toHaveState(value: Subject, name: string, expected: unknown) {
    // On a conversation only the latest turn counts, so an earlier turn's value is never mistaken
    // for the current one.
    const record = runs(value).at(-1),
      entry = record?.state?.find((s) => s.name === name);
    if (!record || !entry)
      throw Error(
        'No state named ' + JSON.stringify(name) + ' was read' + ('turns' in value ? ' on the latest turn' : '') +
          '. Pass state to run().',
      );
    const redacted = record.provenance.redacted;
    return outcome(!redacted && subset(entry.value, expected), !redacted, 'state ' + name, expected, entry.value, [entry], {
      kind: 'redacted',
    });
  },
  toHaveModelCallsAtMost: metric('modelCalls'),
  toHaveToolCallsAtMost: metric('toolCalls'),
  toHaveStepsAtMost: metric('steps'),
  toHaveTotalTokensAtMost: metric('tokens'),
  toHaveTokensAtMost: metric('tokens'),
  toHaveCostAtMost: metric('cost'),
  toCostAtMost: metric('cost'),
  toCompleteWithin: metric('durationMs'),
  async toMeetCriterion(
    value: Execution,
    criterion: string | Criterion,
    evaluator?: Evaluator,
  ): Promise<MatchResult> {
    const scope = assertionScope.getStore();
    if (scope?.evaluationEnabled === false) throw Error('Evaluation is disabled.');
    const selected = evaluator ?? scope?.evaluator;
    if (!selected) throw Error('An explicit evaluator is required.');
    const result = await evaluate(value, criterion, selected, scope?.redaction, {
      task: scope?.task,
      budget: scope?.runBudget,
      appeals: scope?.appeals,
      signal: scope?.signal,
    });
    return {
      pass: result.verdict === 'inconclusive' ? null : result.verdict === 'pass',
      expected: criterion,
      actual: result.verdict,
      explanation: result.explanation,
      evidenceIds: result.evidence.map((e) => e.eventId),
      evaluation: result,
    };
  },
};
interface MatcherContext {
  isNot: boolean;
  utils: { stringify(value: unknown, maxDepth?: number, options?: { min?: boolean }): string };
}
type Check = (subject: any, ...args: any[]) => MaybePromise<MatchResult>;
/** Only a judged requirement can be marked critical, so custom matchers can't opt in. */
function isCriticalRequirement([criterion]: unknown[]) {
  return !!(criterion as Partial<Criterion> | undefined)?.critical;
}
function wrap(matcher: string, check: Check, isCritical?: (args: unknown[]) => boolean) {
  return function (this: MatcherContext, subject: unknown, ...args: unknown[]) {
    const start = performance.now(),
      negated = !!this.isNot,
      scope = assertionScope.getStore();
    const describe = (expected: AsymmetricMatcher) =>
      this.utils.stringify(redactMatcher(expected, scope?.redaction), undefined, { min: true });
    function publish(verdict: Verdict, result: MatchResult, critical = false) {
      const finding = snapshot(
        redactRecord(
          {
            matcher,
            negated,
            verdict,
            expected: describeExpected(result.expected ?? null, describe),
            actual: result.actual ?? null,
            explanation: result.explanation,
            evidenceIds: result.evidenceIds ?? [],
            durationMs: performance.now() - start,
            ...(result.evaluation ? { evaluation: result.evaluation } : {}),
            ...(critical ? { critical: true } : {}),
          },
          scope?.redaction,
        ) as Finding,
      );
      scope?.findings.push(finding);
      if (subject && typeof subject === 'object') {
        const entries = bySubject.get(subject) ?? [];
        entries.push(finding);
        bySubject.set(subject, entries);
      }
      return finding;
    }
    function fail(error: unknown): never {
      publish('error', {
        pass: null,
        expected: null,
        actual: null,
        explanation: serializeError(error).message,
      });
      throw error;
    }
    function finish(result: MatchResult) {
      if (!result || ![true, false, null].includes(result.pass) || typeof result.explanation !== 'string')
        return fail(Error('Invalid matcher result.'));
      if (result.evidenceIds?.length) {
        const seen = new Set(runs(subject as Subject).flatMap(citableIds));
        if (result.evidenceIds.some((id) => !seen.has(id)))
          return fail(Error('Unknown matcher evidence ID.'));
      }
      // A matcher that says which evidence was missing gets a message with the reason and a fix;
      // others, such as judges, keep their own explanation.
      const explained =
        result.pass === null && result.gap ? explainGap(result.gap, result.explanation, negated) : undefined;
      const decided = explained ? { ...result, explanation: explained } : result;
      const f = publish(
        result.pass === null ? 'inconclusive' : result.pass !== negated ? 'pass' : 'fail',
        decided,
        isCritical?.(args),
      );
      if (result.pass === null) throw new InconclusiveError(f.explanation);
      return {
        pass: result.pass,
        expected: f.expected,
        actual: f.actual,
        message: () =>
          'Expected ' +
          (negated ? 'not ' : '') +
          f.explanation +
          ' Expected ' +
          JSON.stringify(f.expected) +
          ', observed ' +
          JSON.stringify(f.actual),
      };
    }
    let result;
    try {
      result = check(subject, ...args);
    } catch (error) {
      return fail(error);
    }
    return result instanceof Promise ? result.then(finish, fail) : finish(result);
  };
}
const meetCriterion = wrap('toMeetCriterion', builtins.toMeetCriterion, isCriticalRequirement);
expect.extend({
  ...Object.fromEntries(Object.entries(builtins).map(([name, fn]) => [name, wrap(name, fn)])),
  toMeetCriterion: meetCriterion,
});
let warnedToSatisfy = false;
// Vitest has its own toSatisfy(predicate, message?). Circuit's judge matcher used the same name
// until 0.4.0, so toSatisfy serves both: a function is Vitest's predicate check, anything else is
// the deprecated judge form of toMeetCriterion.
expect.extend({
  toSatisfy(
    this: MatcherContext,
    subject: unknown,
    criterion: unknown,
    second?: unknown,
  ) {
    if (typeof criterion === 'function') {
      const pass = !!criterion(subject);
      return {
        pass,
        message: () =>
          'expected ' + this.utils.stringify(subject) + (this.isNot ? ' not' : '') + ' to satisfy ' +
          (typeof second === 'string' ? second : (criterion.name || 'the predicate')),
      };
    }
    if (!warnedToSatisfy) {
      warnedToSatisfy = true;
      process.emitWarning('expect(record).toSatisfy(criterion) is deprecated. Use toMeetCriterion.', 'DeprecationWarning');
    }
    return meetCriterion.call(this, subject, criterion, second);
  },
});
export function defineMatcher<A extends unknown[]>(
  name: string,
  definition: {
    requires?: (keyof Execution['coverage'])[];
    check: (record: Execution, ...args: A) => MaybePromise<MatchResult>;
  },
) {
  if (name in builtins || name === 'toSatisfy') throw Error('Cannot replace built-in matcher ' + name);
  expect.extend({
    [name]: wrap(name, (record: Execution, ...args: A) => {
      const missing = definition.requires?.filter((key) => record.coverage[key] !== 'complete');
      return missing?.length
        ? {
            pass: null,
            expected: missing,
            actual: record.coverage,
            explanation: 'Missing telemetry: ' + missing.join(', '),
          }
        : definition.check(record, ...args);
    }),
  });
}
declare module 'vitest' {
  interface Assertion<T = any> {
    toHaveCalledTool(name: string): void;
    toHaveCalledToolWith(name: string, input: unknown): void;
    toHaveCalledToolTimes(name: string, count: number): void;
    toHaveCalledToolsInOrder(names: readonly string[], order?: 'request' | 'completion'): void;
    toHaveCompletedTool(name: string): void;
    toHaveToolResult(name: string, result: unknown): void;
    toHaveNoToolErrors(): void;
    toHaveUsedOnlyTools(names: string[]): void;
    /** The named value the run's `state` option read contains `expected` (a partial match, like toHaveToolResult). */
    toHaveState(name: string, expected: unknown): void;
    toHaveModelCallsAtMost(limit: number): void;
    toCompleteWithin(ms: number): void;
    toHaveStepsAtMost(limit: number): void;
    toHaveToolCallsAtMost(limit: number): void;
    toHaveTotalTokensAtMost(limit: number): void;
    toHaveTokensAtMost(limit: number): void;
    toHaveCostAtMost(limit: number): void;
    toCostAtMost(limit: number): void;
    /** Has an AI judge grade the run against a criterion. */
    toMeetCriterion(criterion: string | Criterion, evaluator?: Evaluator): Promise<void>;
    /** Vitest's predicate check. */
    toSatisfy<E>(matcher: (value: E) => boolean, message?: string): void;
    /** @deprecated Use toMeetCriterion. */
    toSatisfy(criterion: string | Criterion, evaluator?: Evaluator): Promise<void>;
    toMatchSchema(schema: Schema<T>): void;
  }
}
