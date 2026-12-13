import { describe, expect as vitestExpect, test as vitestTest } from 'vitest';
import { test, expect, defineAdapter, runAgent, createEnvironment, ExecutionError, InconclusiveError, runTrials, evaluate, saveExecution, loadExecution } from '../src/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('executions', () => {
  test('runs synchronous and asynchronous functions', async ({ run }) => {
    const one = await run((input: string) => `Hello ${input}`, { input: 'Alice' });
    const two = await run(async (input: number) => ({ value: input }), { input: 3 });
    expect(one.output).toBe('Hello Alice'); expect(two.output).toEqual({ value: 3 });
    expect(one.status).toBe('completed'); expect(Object.isFrozen(one.events)).toBe(true);
    expect(() => expect(one).not.toHaveCalledTool('delete')).toThrow(InconclusiveError);
    expect(() => expect(one).toHaveCalledTool('read')).toThrow(InconclusiveError);
  });
  vitestTest('captures thrown values and timeouts in execution errors', async () => {
    await vitestExpect(runAgent(() => { throw 'bad'; }, { input: null })).rejects.toMatchObject({ name: 'ExecutionError', execution: { status: 'failed', error: { message: 'bad' } } });
    try { await runAgent(() => new Promise(() => {}), { input: null, timeout: 10 }); throw new Error('expected timeout'); }
    catch (error) { vitestExpect(error).toBeInstanceOf(ExecutionError); vitestExpect((error as ExecutionError).execution.status).toBe('timed_out'); }
  });
});
describe('controlled tools', () => {
  const agent = defineAdapter<string, string>({ name: 'fake', capabilities: { tools: 'complete', models: 'complete' }, async execute(input, ctx) { await ctx.callTool('read', { id: input }); return (await ctx.callModel()).type; } });
  test('records request, completion, arguments, model and immutable evidence', async ({ run, tools, model }) => {
    tools.mock('read', { ok: true }); model.respondWithText('done');
    const result = await run(agent, { input: '123' });
    expect(result).toHaveCalledToolWith('read', { id: '123' }); expect(result).toHaveToolResult('read', { ok: true });
    expect(result).toHaveModelCallsAtMost(1); expect(result).toHaveNoToolErrors();
    expect(result.events.map(e => e.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
  test('blocks forbidden and unmocked tools before execution', async ({ run, tools }) => {
    tools.forbid('read');
    try { await run(agent, { input: 'x' }); throw new Error('expected failure'); }
    catch (error) { expect(error).toBeInstanceOf(ExecutionError); const execution = (error as ExecutionError).execution; expect(execution.events.map(e => e.type)).toContain('tool.blocked'); expect(execution.events.map(e => e.type)).not.toContain('tool.started'); }
  });
  test('sequential mocks do not silently fall back', async ({ tools }) => {
    tools.mock('read').rejectOnce(new Error('offline')).resolveOnce({ ok: true });
    const signal = new AbortController().signal;
    await expect(tools.invoke('read', {}, signal)).rejects.toThrow('offline');
    await expect(tools.invoke('read', {}, signal)).resolves.toEqual({ ok: true });
    await expect(tools.invoke('read', {}, signal)).rejects.toThrow('No scripted response');
  });
});
describe('reliability and evidence', () => {
  vitestTest('keeps independent trial outcomes and counts errors', async () => {
    const report = await runTrials(async (env, trial) => { if (trial === 1) env.tools.mock('only-first', 1); if (trial === 2) await env.tools.invoke('only-first', {}, new AbortController().signal); }, { trials: 3, minPassRate: 0.5 });
    vitestExpect(report).toMatchObject({ passed: 2, errors: 1, verdict: 'error', passRate: 2 / 3 });
  });
  vitestTest('redacts artifacts, validates versions, and evaluates recorded evidence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-'));
    try {
      const execution = await runAgent((input: { password: string }) => ({ answer: 'yes', apiKey: input.password }), { input: { password: 'secret-value' } });
      const path = join(dir, 'run.json'); await saveExecution(execution, path); const replay = await loadExecution(path);
      vitestExpect(replay.input).toEqual({ password: '[REDACTED]' });
      const finding = await evaluate(replay, 'answer is yes', { async evaluate(evidence, criterion) { return { verdict: 'pass', criterion: criterion.criterion, explanation: 'Answer recorded', evidence: [{ eventId: evidence.events[1]!.id }], evaluator: { provider: 'fake', model: 'fake' } }; } });
      vitestExpect(finding.verdict).toBe('pass');
      await vitestExpect(evaluate(replay, 'answer is yes', { async evaluate(_evidence, criterion) { return { verdict: 'pass', criterion: criterion.criterion, explanation: 'bad', evidence: [{ eventId: 'made-up' }], evaluator: { provider: 'fake', model: 'fake' } }; } })).rejects.toThrow('nonexistent evidence');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
