import { describe, expect, test } from 'vitest';
import { defineJudge, evaluate, openAIEvaluator, runAgent, type Evaluator } from '../src/index.js';
import { judgeCase } from '../src/judge-case-run.js';
import { RunBudgetCounter } from '../src/run-budget.js';

const record = await runAgent(() => 'Your "gold" plan\nrenews in May.', { input: null });
const answerId = record.events.at(-1)!.id;
const reply = (patch: object = {}) =>
  JSON.stringify({ explanation: 'It says May.', ids: [`e${record.events.length}`], verdict: 'pass', ...patch });

/** An OpenAI judge that gives `replies` in turn and records the user message of each request. */
function scriptedJudge(...replies: (string | null)[]) {
  const messages: string[] = [];
  const judge = openAIEvaluator({
    apiKey: 'k',
    model: 'm',
    fetch: async (_url, init) => {
      messages.push(JSON.parse(String(init?.body)).messages[1].content);
      const content = replies[messages.length - 1] ?? null;
      return Response.json({
        model: 'm-1',
        choices: [{ message: { content } }],
        usage: { total_tokens: 10, prompt_tokens: 8, ...(messages.length === 1 && { completion_tokens: 2 }) },
      });
    },
  });
  return { judge, messages };
}

describe('a reply that cannot be used', () => {
  test.each([
    ['is not JSON', 'Verdict: pass', 'It was not valid JSON.'],
    ['has the wrong shape', reply({ verdict: 'maybe' }), 'It did not have the required shape.'],
    ['cites an unknown ID', reply({ ids: ['e99'] }), 'It cited an ID that is not in the evidence.'],
    ['cites nothing', reply({ ids: [] }), 'A pass must cite at least one ID from the evidence.'],
    ['is empty', null, 'The judge returned no reply text.'],
  ])('gets one more try when it %s', async (_, bad, problem) => {
    const { judge, messages } = scriptedJudge(bad, reply());
    const finding = await evaluate(record, 'Says when', judge);
    expect(finding).toMatchObject({ verdict: 'pass', evidence: [{ eventId: answerId }] });
    // Both calls count. Only the first one reported output tokens, so their total is unknown.
    expect(finding.usage).toEqual({ tokens: 20, inputTokens: 16 });
    expect(messages).toHaveLength(2);
    expect(messages[1]!.startsWith(messages[0]!)).toBe(true);
    expect(messages[1]!.slice(messages[0]!.length)).toBe(
      `\n\nYour previous reply could not be used. ${problem} Answer the same requirement again.`,
    );
  });

  test('is inconclusive after the second try, and names the judge', async () => {
    const { judge, messages } = scriptedJudge('no', reply({ ids: ['e99'] }), reply());
    const finding = await evaluate(record, 'Says when', defineJudge({ name: 'plans', evaluator: judge }));
    expect(messages).toHaveLength(2);
    expect(finding).toMatchObject({
      verdict: 'inconclusive',
      explanation:
        'The judge gave no usable reply in two tries. The judge cited "e99", which is not in the evidence it was given.',
      evidence: [],
      evaluator: { provider: 'openai', model: 'm', version: 'm-1' },
      usage: { tokens: 20 },
      judge: { name: 'plans' },
    });
  });

  test('goes to the appeals judge', async () => {
    const finding = await evaluate(
      record,
      'Says when',
      defineJudge({ name: 'plans', evaluator: scriptedJudge('no', 'no').judge, appeal: scriptedJudge(reply()).judge }),
    );
    expect(finding).toMatchObject({
      verdict: 'pass',
      appeal: { status: 'overturned', original: { verdict: 'inconclusive' } },
    });
  });

  test('counts each try in the run budget, which can refuse the second', async () => {
    const { judge, messages } = scriptedJudge('no', reply());
    const budget = new RunBudgetCounter({ modelCalls: 1 });
    const finding = await evaluate(record, 'Says when', judge, undefined, { budget });
    expect(finding).toMatchObject({
      verdict: 'inconclusive',
      explanation: expect.stringMatching(
        /the run budget refused a second try \(.*modelCalls.*\)\. The reply is not valid JSON/,
      ),
      evaluator: { provider: 'openai', model: 'm' },
      usage: { tokens: 10, outputTokens: 2 },
    });
    expect(messages).toHaveLength(1);
  });

  test.each([
    ['alone', () => scriptedJudge().judge],
    [
      'with an appeals judge that fails too',
      () => defineJudge({ name: 'x', evaluator: scriptedJudge().judge, appeal: scriptedJudge().judge }),
    ],
  ])('is not a verdict in a judge test, %s', async (_, make) => {
    const run = await judgeCase(record, { criterion: 'Says when' }, make(), 1);
    expect(run.findings).toEqual([]);
    expect(run.unusable).toHaveLength(1);
  });
});

describe('a custom evaluator', () => {
  const citing = (evidence: { eventId: string; excerpt?: string }[]): Evaluator => ({
    evaluate: async (_record, { criterion }) => ({
      verdict: 'pass',
      criterion,
      explanation: 'Checked.',
      evidence,
      evaluator: { provider: 'local', model: 'x' },
    }),
  });

  test.each(['Your "gold" plan', 'plan\nrenews', '"gold\\" plan\\nrenews'])('may quote %j', async (excerpt) => {
    expect(await evaluate(record, 'x', citing([{ eventId: answerId, excerpt }]))).toMatchObject({ verdict: 'pass' });
  });

  test.each([
    [
      'a quote that is not there',
      [{ eventId: answerId, excerpt: 'silver' }],
      `Evaluator excerpt does not match evidence "${answerId}": "silver".`,
    ],
    ['an ID that is not there', [{ eventId: 'made-up' }], 'Evaluator cited nonexistent evidence: "made-up".'],
    ['no citation', [], 'Evaluator must cite evidence for a pass or fail.'],
  ])('is inconclusive with %s', async (_, evidence, explanation) => {
    expect(await evaluate(record, 'x', citing(evidence))).toMatchObject({
      verdict: 'inconclusive',
      explanation,
      evidence: [],
    });
  });
});
