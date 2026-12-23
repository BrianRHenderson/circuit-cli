// Reports for the tests of the pages, made from real trials.
import { expect } from 'vitest';
import { defineAdapter, defineJudge, runAgent, runTrials } from '../../src/index.js';
import { assertionScope } from '../../src/matchers.js';

/**
 * A case from real trials, as a report holds it. Each answer is one trial, and fails when it starts with
 * "bad". `text` is every name and value that a test or an agent can choose.
 */
export async function savedCase(answers: string[], text = 'plain') {
  const agent = defineAdapter<string, string>({
    name: text,
    capabilities: 'controlled',
    async execute(answer, ctx) {
      await ctx.callTool(text, { note: text });
      await ctx.callTool('broken', {}).catch(() => {});
      return answer;
    },
  });
  const judge = defineJudge({
    name: 'tone',
    instructions: 'Be fair.',
    evaluator: {
      async evaluate(record, { criterion }) {
        const evidence = [
          { eventId: record.events.find((event) => event.type === 'tool.succeeded')!.id, excerpt: text },
        ];
        const verdict = String(record.output).startsWith('bad') ? 'fail' : 'pass';
        return { verdict, criterion, explanation: text, evidence, evaluator: { provider: text, model: text } };
      },
    },
  });
  const report = await runTrials(
    async (env) => {
      await assertionScope.run({ findings: env.findings }, async () => {
        env.tools.mock(text, { reply: text });
        env.tools.mock('broken').reject(Object.assign(Error(text), { name: text }));
        const input = answers[env.trial - 1]!;
        const record = await runAgent(agent, { input, state: () => ({ [text]: text }) }, env);
        env.records.push(record);
        await expect(record).toMeetCriterion(text, judge);
      });
    },
    { trials: answers.length },
  );
  const { verdict } = report;
  const saved = { id: 'case', idSource: 'stable', name: text, location: text + ':1', verdict, message: '' };
  return { ...saved, report: { ...report, testId: 'case', fixtureHash: null, configHash: 'config' } };
}
/** Any, so a test can change one field. */
export const run = (cases: unknown[], fields: object = {}): any =>
  JSON.parse(JSON.stringify({ version: 2, exitCode: 1, errors: [], cases, ...fields }));

interface Refund {
  id?: string;
  /** How often the agent pays the money back, for each trial. Once is right. */
  refunds: number[];
  input?: string;
  promptHash?: string;
  /** Agent runs in each trial. */
  runs?: number;
}
/** A test of an agent that must pay back once, as a report holds it. Its name is `name of <id>`. */
export async function refundCase({ id = 'refund', refunds, input = 'ORD-1', promptHash = 'v1', runs = 1 }: Refund) {
  const report = await runTrials(
    async (env) => {
      env.tools.mock('issueRefund', { ok: true });
      const times = refunds[env.trial - 1]!;
      const agent = defineAdapter<string, string>({
        name: 'support',
        capabilities: 'controlled',
        async execute(order, ctx) {
          for (let i = 0; i < times; i++) await ctx.callTool('issueRefund', { order });
          return 'done';
        },
      });
      for (let i = 0; i < runs; i++) env.records.push(await runAgent(agent, { input, metadata: { promptHash } }, env));
      expect(times).toBe(1);
    },
    { trials: refunds.length },
  );
  const { verdict } = report;
  const saved = { id, idSource: 'stable', name: 'name of ' + id, location: id + ':1', verdict, message: '' };
  return { ...saved, report: { ...report, testId: id, fixtureHash: null, configHash: 'config' } };
}

/** What `page(hostile)` leaves of a hostile text once its escaped form is replaced, next to `page('plain')`. */
export async function escaping(page: (text: string) => Promise<string>) {
  const escape = (text: string) =>
    text.replace(/[&<>"']/g, (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": '#39' }[c]};`);
  const hostile = `</script></style></pre></title><script>alert("1")</script><img src=x onerror='x'> & Zoë 🧾`;
  const shown = await page(hostile);
  return {
    left: shown.replaceAll(escape(JSON.stringify(hostile).slice(1, -1)), 'plain').replaceAll(escape(hostile), 'plain'),
    plain: await page('plain'),
    times: shown.split(escape(hostile)).length - 1,
  };
}

/** The text of each match of `pattern` in a page, without its tags. */
export const texts = (page: string, pattern: RegExp) =>
  Array.from(page.matchAll(pattern), (match) => match[1]!.split(/<[^>]*>/).join(''));
