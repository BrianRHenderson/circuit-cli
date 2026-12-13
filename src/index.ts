import { expect, test as base } from 'vitest';
import { createEnvironment, runAgent, type Agent, type AgentEvent, type CompletedExecution, type Environment, type Execution, type Message, type RunOptions } from './core.js';
export * from './core.js';
export * from './evidence.js';
export * from './trials.js';
import { evaluate, type Criterion, type Evaluator } from './evidence.js';

export class InconclusiveError extends Error {
  constructor(message: string) { super(`INCONCLUSIVE: ${message}`); this.name = 'InconclusiveError'; }
}
export interface Conversation<I, O> {
  readonly turns: CompletedExecution<I, O>[];
  send(input: I): Promise<CompletedExecution<I, O>>;
  turn(number: number): CompletedExecution<I, O>;
  reset(history?: Message[]): void;
}
export interface CircuitFixtures {
  run<I, O>(agent: Agent<I, O>, options: RunOptions<I>): Promise<CompletedExecution<I, O>>;
  tools: Environment['tools']; model: Environment['model'];
  conversation<I, O>(agent: Agent<I, O>, options?: { history?: Message[]; timeout?: number }): Conversation<I, O>;
}
export const test = base.extend<CircuitFixtures>({
  tools: async ({}, use) => { await use(createEnvironment().tools); },
  model: async ({}, use) => { await use(createEnvironment().model); },
  run: async ({ tools, model, task }, use) => { await use((agent, options) => runAgent(agent, { testId: task.id, ...options }, { tools, model })); },
  conversation: async ({ run }, use) => {
    function makeConversation<I, O>(agent: Agent<I, O>, options: { history?: Message[]; timeout?: number } = {}): Conversation<I, O> {
      let history: Message[] = [...(options.history ?? [])]; const turns: CompletedExecution<I, O>[] = [];
      return {
        turns,
        async send(input: I) { const result = await run(agent, { input, history, timeout: options.timeout }); turns.push(result); history = [...history, { role: 'user', content: input }, { role: 'assistant', content: result.output }]; return result; },
        turn(number: number) { const turn = turns[number - 1]; if (!turn) throw new Error(`Conversation has no turn ${number} (turns are numbered from 1).`); return turn; },
        reset(seed: Message[] = []) { turns.length = 0; history = [...seed]; },
      };
    }
    await use(makeConversation);
  },
});

type Subject = Execution | Conversation<unknown, unknown>;
function executions(value: Subject): readonly Execution[] {
  if (value && 'schemaVersion' in value && value.schemaVersion === 1) return [value];
  if (value && 'turns' in value && Array.isArray(value.turns)) return value.turns;
  throw new Error('Expected a Circuit execution or conversation.');
}
function toolEvents(value: Subject): { events: AgentEvent[]; complete: boolean } {
  const runs = executions(value);
  return { events: runs.flatMap(r => r.events.filter(e => e.type.startsWith('tool.'))), complete: runs.length > 0 && runs.every(r => r.coverage.tools === 'complete') };
}
function outcome(found: boolean, complete: boolean, isNot: boolean, expectation: string, actual: unknown) {
  // Observed evidence proves presence; absence requires complete coverage.
  if (!found && !complete) throw new InconclusiveError(`Cannot establish ${expectation}: tool observation is incomplete or unavailable.`);
  return { pass: found, message: () => `Expected ${isNot ? 'not ' : ''}${expectation}. Observed: ${JSON.stringify(actual)}` };
}
function subset(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length && expected.every((v, i) => subset(actual[i], v));
  if (expected && typeof expected === 'object') return !!actual && typeof actual === 'object' && Object.entries(expected).every(([key, value]) => key in actual && subset((actual as Record<string, unknown>)[key], value));
  return false;
}
const matchers = {
  async toSatisfy(this: { isNot: boolean }, subject: Execution, criterion: string | Criterion, evaluator: Evaluator) {
    const finding = await evaluate(subject, criterion, evaluator);
    if (finding.verdict === 'inconclusive') throw new InconclusiveError(finding.explanation);
    return { pass: finding.verdict === 'pass', message: () => `Expected semantic criterion ${this.isNot ? 'not ' : ''}to pass: ${finding.criterion}. ${finding.explanation} Evidence: ${finding.evidence.map(e => e.eventId).join(', ')}` };
  },
  toHaveCalledTool(this: { isNot: boolean }, subject: Subject, name: string) { const { events, complete } = toolEvents(subject); const calls = events.filter(e => e.type === 'tool.requested'); return outcome(calls.some(e => e.name === name), complete, this.isNot, `tool ${name} to have been called`, calls.map(e => e.name)); },
  toHaveCalledToolWith(this: { isNot: boolean }, subject: Subject, name: string, args: unknown) { const { events, complete } = toolEvents(subject); const calls = events.filter(e => e.type === 'tool.requested' && e.name === name); return outcome(calls.some(e => subset(e.input, args)), complete, this.isNot, `tool ${name} to have been called with ${JSON.stringify(args)}`, calls.map(e => e.input)); },
  toHaveCalledToolTimes(this: { isNot: boolean }, subject: Subject, name: string, count: number) { const { events, complete } = toolEvents(subject); const actual = events.filter(e => e.type === 'tool.requested' && e.name === name).length; if (!complete && !(this.isNot && actual === count) && actual <= count) throw new InconclusiveError(`Cannot establish the number of ${name} calls with incomplete tool observation.`); return { pass: actual === count, message: () => `Expected ${name} ${this.isNot ? 'not ' : ''}to be called ${count} times; observed ${actual}.` }; },
  toHaveCalledToolsInOrder(this: { isNot: boolean }, subject: Subject, names: string[]) { const { events, complete } = toolEvents(subject); const calls = events.filter(e => e.type === 'tool.requested').map(e => e.name); let i = 0; for (const name of calls) if (name === names[i]) i++; return outcome(i === names.length, complete, this.isNot, `tools in order ${JSON.stringify(names)}`, calls); },
  toHaveCompletedTool(this: { isNot: boolean }, subject: Subject, name: string) { const { events, complete } = toolEvents(subject); return outcome(events.some(e => e.type === 'tool.succeeded' && e.name === name), complete, this.isNot, `tool ${name} to have completed`, events.filter(e => e.name === name)); },
  toHaveToolResult(this: { isNot: boolean }, subject: Subject, name: string, result: unknown) { const { events, complete } = toolEvents(subject); const successes = events.filter(e => e.type === 'tool.succeeded' && e.name === name); return outcome(successes.some(e => subset(e.result, result)), complete, this.isNot, `tool ${name} to return ${JSON.stringify(result)}`, successes.map(e => e.result)); },
  toHaveNoToolErrors(this: { isNot: boolean }, subject: Subject) { const { events, complete } = toolEvents(subject); const errors = events.filter(e => e.type === 'tool.failed' || e.type === 'tool.blocked'); if (!errors.length && !complete) throw new InconclusiveError('Cannot establish absence of tool errors with incomplete observation.'); return { pass: errors.length === 0, message: () => `Expected ${this.isNot ? 'some' : 'no'} tool errors; observed ${JSON.stringify(errors)}.` }; },
  toHaveUsedOnlyTools(this: { isNot: boolean }, subject: Subject, names: string[]) { const { events, complete } = toolEvents(subject); const unexpected = events.filter(e => e.type === 'tool.requested' && !names.includes(e.name ?? '')); if (!unexpected.length && !complete) throw new InconclusiveError('Cannot establish the complete set of tools used.'); return { pass: unexpected.length === 0, message: () => `Expected ${this.isNot ? 'other tools than' : 'only tools'} ${JSON.stringify(names)}; unexpected calls: ${JSON.stringify(unexpected.map(e => e.name))}.` }; },
  toHaveModelCallsAtMost(this: { isNot: boolean }, subject: Execution, limit: number) { const actual = subject.metrics.modelCalls; if (actual === null) throw new InconclusiveError('Model call observation is unavailable.'); return { pass: actual <= limit, message: () => `Expected model calls ${this.isNot ? 'not ' : ''}at most ${limit}; observed ${actual}.` }; },
  toCompleteWithin(this: { isNot: boolean }, subject: Execution, ms: number) { return { pass: subject.metrics.durationMs <= ms, message: () => `Expected execution ${this.isNot ? 'not ' : ''}within ${ms}ms; observed ${subject.metrics.durationMs.toFixed(1)}ms.` }; },
  toMatchSchema(this: { isNot: boolean }, value: unknown, schema: { safeParse?: (v: unknown) => { success: boolean; error?: unknown }; validate?: (v: unknown) => boolean }) {
    if (typeof schema?.safeParse !== 'function' && typeof schema?.validate !== 'function') throw new Error('Schema must provide safeParse(value) or validate(value).');
    const result = schema.safeParse?.(value); const pass = result ? result.success : schema.validate!(value);
    return { pass, message: () => `Expected value ${this.isNot ? 'not ' : ''}to match schema${result?.error ? `: ${String(result.error)}` : '.'}` };
  },
};
expect.extend(matchers);
declare module 'vitest' {
  interface Assertion<T = any> {
    toHaveCalledTool(name: string): void; toHaveCalledToolWith(name: string, input: unknown): void; toHaveCalledToolTimes(name: string, count: number): void;
    toHaveCalledToolsInOrder(names: string[]): void; toHaveCompletedTool(name: string): void; toHaveToolResult(name: string, result: unknown): void;
    toHaveNoToolErrors(): void; toHaveUsedOnlyTools(names: string[]): void; toHaveModelCallsAtMost(limit: number): void; toCompleteWithin(ms: number): void;
    toSatisfy(criterion: string | Criterion, evaluator: Evaluator): Promise<void>;
    toMatchSchema(schema: { safeParse?: (value: unknown) => { success: boolean; error?: unknown }; validate?: (value: unknown) => boolean }): void;
  }
}
export { expect };
