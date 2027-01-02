// How reports show a live model call that got no reply. tests/live-calls.test.ts covers what an attempt keeps.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { defineModelCall, runAgent, runTrials, type TrialEnvironment } from '../src/index.js';
import type { Redaction } from '../src/redaction.js';
import { redactRecord } from '../src/redaction.js';
import { loadReport, parseReport } from '../src/report-reader.js';
import { junit, terminal, type RunReport } from '../src/run-report.js';
import type { TrialOptions } from '../src/trials.js';
import { runReports, type CliReports } from './support/cli-reports.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

const http = (status: number) => Object.assign(Error('refused'), { status });
/** A model that answers with a text, throws an error, or never answers. */
const asks = (answer: string | Error | null) =>
  defineModelCall<null>({
    name: 'model',
    call: async () => {
      if (answer instanceof Error) throw answer;
      return answer ?? new Promise<string>(() => {});
    },
  });

/** Runs `body` in trials, and returns the run as the reporters get it. */
async function runOf(
  body: (ask: (answer: string | Error | null) => Promise<unknown>, env: TrialEnvironment) => Promise<void>,
  options: Partial<TrialOptions> = {},
  redaction?: Redaction,
): Promise<RunReport> {
  const report = await runTrials(
    async (env) => {
      const ask = async (answer: string | Error | null) => {
        try {
          const record = await runAgent(asks(answer), { input: null, mode: 'live', timeout: 40 }, env);
          env.records.push(record);
          return record.output;
        } catch (error) {
          env.records.push((error as { execution: TrialEnvironment['records'][number] }).execution);
          throw error;
        }
      };
      await body(ask, env);
    },
    { trials: 1, ...options },
  );
  const { verdict } = report;
  const details = { testId: 'case', fixtureHash: null, configHash: 'config' };
  const only = { id: 'case', idSource: 'stable' as const, name: 'case', location: 'a.test.ts:1', verdict, message: '' };
  const exitCode = { pass: 0, fail: 1, error: 2, inconclusive: 3 }[verdict];
  const run = { version: 2, exitCode, errors: [], cases: [{ ...only, report: { ...report, ...details } }] };
  return redactRecord(run, redaction) as RunReport;
}
const linesOf = (run: RunReport, verbose = false) =>
  terminal(run, { verbose })
    .split('\n')
    .map((line) => line.trim());
const about = (lines: string[]) => lines.filter((line) => /model (reply|call)s? (in|to)|No reply|NOTE/.test(line));
const noReply = (why: string, replies = 0) =>
  `No reply to a model call: ${why}. Replies in this execution: ${replies}.`;

describe('the terminal', () => {
  test('a passing test names the trial that got no reply, and its failure', async () => {
    const lines = linesOf(
      await runOf(async (ask, { trial }) => void (await ask(trial === 3 ? null : 'yes')), {
        trials: 4,
        minPassRate: 0.75,
      }),
    );
    expect(lines[0]).toMatch(/^PASS case/);
    expect(about(lines)).toEqual([
      'NOTE no model reply in an execution of trial 3: 0 of 1 live model call answered',
      noReply('timed out, cause unknown'),
    ]);
    expect(lines[lines.indexOf(noReply('timed out, cause unknown')) - 1]).toMatch(/^Trial 3 fail Agent timed_out/);
  });

  test('a wrong answer gets no such line', async () => {
    const wrong = await runOf(
      async (ask, { trial }) => void expect(await ask('yes')).toBe(trial === 3 ? 'no' : 'yes'),
      {
        trials: 4,
        minPassRate: 0.75,
      },
    );
    expect(wrong.cases[0]!.verdict).toBe('pass');
    expect(about(linesOf(wrong))).toEqual([]);
    expect(about(linesOf(wrong, true))).toEqual([]);
  });

  test('a quiet pass with a fallback has one more line', async () => {
    const run = await runOf(async (ask) => void (await ask(http(404)).catch(() => 'fallback')));
    const note = 'NOTE no model reply in an execution: 0 of 1 live model call answered';
    expect(linesOf(run).slice(1, 3)).toEqual([note, '']);
    expect(about(linesOf(run, true))).toEqual([note]);
  });

  test.each<[string, Error | null, string]>([
    ['a rejection', http(404), 'rejected with HTTP 404'],
    ['a refused connection', Object.assign(Error('x'), { code: 'ECONNREFUSED' }), 'connection failed (ECONNREFUSED)'],
    ['a timeout', null, 'timed out, cause unknown'],
    ['anything else', Error('x'), 'failed, cause unknown'],
  ])('one failed trial says once that it was %s', async (_, answer, why) => {
    const run = await runOf(async (ask) => void (await ask(answer)));
    expect(about(linesOf(run))).toEqual([noReply(why)]);
  });

  test('an earlier attempt is told from the one that decided', async () => {
    let asked = 0;
    const run = await runOf(async (ask) => void (await ask(asked++ ? 'yes' : http(503))), { retries: 1 });
    expect(run.cases[0]!.verdict).toBe('pass');
    const first = noReply('rejected with HTTP 503') + ' (attempt 1 of 2)';
    expect(about(linesOf(run))).toEqual([first]);
    expect(about(linesOf(run, true))).toEqual([
      'NOTE no model reply in an execution (attempt 1 of 2): 0 of 1 live model call answered',
      first,
    ]);
  });

  test('a handled call between answered ones is only in the verbose text, and never counts as no reply', async () => {
    const agent = defineModelCall<null>({ name: 'unused', call: async () => 'unused' });
    const report = await runTrials(
      async (env) => {
        await runAgent(
          {
            ...agent,
            async execute(_input, ctx) {
              const reply = async () => ({ result: { type: 'text' as const, text: 'yes' } });
              await ctx.callModel(null, reply);
              await ctx.callModel(null, () => Promise.reject(http(503))).catch(() => {});
              return 'done';
            },
          },
          { input: null, mode: 'live' },
          env,
        );
      },
      { trials: 1 },
    );
    const base = await runOf(async () => {});
    const run = { ...base, cases: [{ ...base.cases[0]!, report: { ...base.cases[0]!.report!, ...report } }] };
    expect(about(linesOf(run))).toEqual([]);
    expect(about(linesOf(run, true))).toEqual([
      'NOTE a model call got no reply in an execution: 1 of 2 live model calls answered',
    ]);
  });

  test('trials that differ only in their model calls are not shown as one', async () => {
    const run = await runOf(
      async (ask, { trial }) => {
        const answer = await ask(trial === 2 ? http(404) : 'yes').catch(() => 'yes');
        expect(answer).toBe('no');
      },
      { trials: 3 },
    );
    const lines = linesOf(run);
    expect(lines.filter((line) => /^Trials? [\d, ]+ fail/.test(line)).map((line) => line.split(' fail')[0])).toEqual([
      'Trials 1, 3',
      'Trial 2',
    ]);
    expect(about(lines)).toEqual(['NOTE no model reply in an execution of trial 2: 0 of 1 live model call answered']);
  });

  test('nine timeouts and three wrong answers keep their own evidence', async () => {
    const run = await runOf(async (ask, { trial }) => void expect(await ask(trial % 4 ? null : 'yes')).toBe('no'), {
      trials: 12,
      concurrency: 12,
    });
    const lines = linesOf(run);
    const silent = [1, 2, 3, 5, 6, 7, 9, 10, 11];
    expect(about(lines)).toEqual([
      `NOTE no model reply in an execution of trials ${silent.join(', ')}: 0 of 1 live model call answered`,
      ...silent.map(() => noReply('timed out, cause unknown')),
    ]);
    expect(lines.filter((line) => line.startsWith('Trials 4, 8, 12 fail'))).toHaveLength(1);
    for (const { trial, attempts } of run.cases[0]!.report!.trials) {
      const [{ records, failure, unansweredCalls }] = attempts as [(typeof attempts)[number]];
      const { id } = records[0]!;
      if (silent.includes(trial)) {
        expect(failure).toMatchObject({ kind: 'timeout', replies: 0 });
        expect(unansweredCalls).toEqual([{ executionId: id, calls: 1, replies: 0 }]);
      } else {
        expect([failure, unansweredCalls]).toEqual([undefined, undefined]);
        expect(lines).toContain(`Trial ${trial} run ${id}`);
      }
    }
  });
});

describe('redaction', () => {
  const failing = (redaction: Redaction) => runOf(async (ask) => void (await ask(http(404))), {}, redaction);

  test('a secret that is one of the fixed words leaves the diagnostic alone', async () => {
    const run = await failing({ secrets: ['model-call', 'rejected'] });
    expect(run.cases[0]!.report!.trials[0]!.attempts[0]!.failure).toEqual({
      stage: 'model-call',
      kind: 'rejected',
      status: 404,
      replies: 0,
    });
  });

  test.each([
    ['status', 'rejected'],
    ['code', 'rejected with HTTP 404'],
  ])('a masked %s leaves the rest', async (key, why) => {
    const run = await failing({ keys: [key] });
    expect(about(linesOf(run))).toEqual([noReply(why)]);
    // The same name can be in a record, which the reader checks strictly.
    run.cases[0]!.report!.trials[0]!.attempts[0]!.records = [];
    const [attempt] = parseReport(run).cases[0]!.trials[0]!.attempts;
    expect(attempt!.failure).toMatchObject({ kind: 'rejected', replies: 0 });
  });

  // Only a failed check is compared with other trials, so a rejection that ends the attempt doesn't get there.
  test.each<[string, string[]]>([
    ['unansweredCalls', ['Trial 1', 'Trial 2', 'Trial 3']],
    ['calls', ['Trial 1', 'Trial 2', 'Trial 3']],
    // It isn't part of the comparison.
    ['executionId', ['Trials 1, 2, 3']],
  ])('with a masked %s, trials with a wrong fallback are still shown', async (key, groups) => {
    const wrong = async (redaction: Redaction) =>
      runOf(
        async (ask) => void expect(await ask(http(404)).catch(() => 'fallback')).toBe('right'),
        { trials: 3 },
        redaction,
      );
    const shown = (run: RunReport) => linesOf(run).flatMap((line) => line.match(/^(Trials? [\d, ]+) fail/)?.[1] ?? []);
    expect(shown(await wrong({}))).toEqual(['Trials 1, 2, 3']);
    const run = await wrong({ keys: [key] });
    expect(shown(run)).toEqual(groups);
    for (const text of [terminal(run, { verbose: true }), junit(run)]) expect(text).toContain("'fallback'");
  });

  test.each(['failure', 'kind', 'replies', 'unansweredCalls', 'executionId'])(
    'a masked %s can be shown and read',
    async (key) => {
      const run = await failing({ keys: [key] });
      for (const text of [terminal(run), terminal(run, { verbose: true }), junit(run)]) {
        expect(text).toContain('FAIL case');
        expect(text).not.toMatch(/undefined|NaN|\[object/);
      }
      expect(parseReport(run).cases[0]!.trials[0]!.verdict).toBe('fail');
    },
  );
});

// The whole way, as a user has it: a server, the built command, and the three formats.
describe('the command', () => {
  let sandbox: CliSandbox;
  const outer = 'outer-sentinel-4417';
  const nested = 'nested-sentinel-9923';
  let passing: CliReports;
  let failing: CliReports;
  let unmasked: CliReports;
  let masked: CliReports[];
  const run = (name: string) => runReports(sandbox, name);
  const caseOf = ({ report }: CliReports, name: string) => report.cases.find((item) => item.name === name)!;
  /** The lines of one test in the terminal. */
  const block = ({ text }: CliReports, name: string) => {
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => /^(PASS|FAIL|ERROR) /.test(line) && line.includes(name));
    const length = lines.slice(start + 1).findIndex((line) => !line.startsWith('  '));
    return lines.slice(start, start + 1 + length).map((line) => line.trim());
  };

  beforeAll(async () => {
    sandbox = createCliSandbox('circuit-unanswered-');
    writeFileSync(
      join(sandbox.dir, 'server.ts'),
      `import { createServer } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
import { defineModelCall } from 'circuit-cli';
const requests: Record<string, number> = {};
// The path says what comes back. \`/hang\` takes the request and never answers.
const server = createServer((request, response) => {
  const path = request.url!;
  requests[path] = (requests[path] ?? 0) + 1;
  if (path === '/hang') return;
  if (path === '/404' || (path === '/recovers' && requests[path] === 1))
    response.writeHead(path === '/404' ? 404 : 503).end();
  else response.end(path === '/wrong' ? 'wrong' : 'right');
});
beforeAll(() => new Promise<void>((done) => void server.listen(0, '127.0.0.1', done)));
afterAll(() => { server.closeAllConnections(); return new Promise<void>((done) => void server.close(() => done())); });
export const model = defineModelCall<string>({
  name: 'model',
  call: async (path, signal) => {
    const { port } = server.address() as { port: number };
    const reply = await fetch('http://127.0.0.1:' + port + path, { signal });
    if (!reply.ok) throw Object.assign(Error('HTTP error <&> ${outer}', { cause: Error('${nested}') }), { status: reply.status });
    return reply.text();
  },
});
`,
    );
    writeFileSync(
      join(sandbox.dir, 'circuit.config.ts'),
      `export default { mode: 'live', redaction: { secrets: ['${outer}', '${nested}'] } };`,
    );
    writeFileSync(
      join(sandbox.dir, 'passing.circuit.test.ts'),
      `import { test, expect } from 'circuit-cli';
import { model } from './server.ts';
// Only this one is meant to run out of time. On a busy computer, an answer can take longer than that.
const silent = { input: '/hang', timeout: 1500 };
test('19 of 20', { trials: 20, minPassRate: 0.95, concurrency: 20 }, async ({ run, trial }) => {
  expect((await run(model, trial === 7 ? silent : { input: '/right' })).output).toBe('right');
});
test('one wrong answer', { trials: 20, minPassRate: 0.95, concurrency: 20 }, async ({ run, trial }) => {
  expect((await run(model, { input: trial === 7 ? '/wrong' : '/right' })).output).toBe('right');
});
test('95 of 100', { trials: 100, minPassRate: 0.9, retries: 0, concurrency: 20 }, async ({ run, trial }) => {
  const path = [10, 20, 30, 50].includes(trial) ? '/wrong' : '/right';
  expect((await run(model, trial === 42 ? silent : { input: path })).output).toBe('right');
});
test('fallback', async ({ run }) => {
  await run({ ...model, execute: (input: string, ctx) => model.execute(input, ctx).catch(() => 'fallback') }, { input: '/404' });
});
test('recovers', { retries: 1 }, async ({ run }) => {
  expect((await run(model, { input: '/recovers' })).output).toBe('right');
});
`,
    );
    writeFileSync(
      join(sandbox.dir, 'failing.circuit.test.ts'),
      `import { test } from 'circuit-cli';
import { model } from './server.ts';
test('rejected', async ({ run }) => { await run(model, { input: '/404' }); });
`,
    );
    // A handled rejection with a wrong fallback, and a rejection that nobody handles, with and without a mask.
    for (const keys of [[], ['unansweredCalls']]) {
      const folder = join(sandbox.dir, keys[0] ?? 'unmasked');
      mkdirSync(folder);
      writeFileSync(
        join(folder, 'circuit.config.ts'),
        `export default { mode: 'live', redaction: { keys: ${JSON.stringify(keys)}, secrets: ['${outer}', '${nested}'] } };`,
      );
      writeFileSync(
        join(folder, 'handled.circuit.test.ts'),
        `import { test, expect } from 'circuit-cli';
import { model } from '../server.ts';
const agent = { ...model, execute: (input: string, ctx) => model.execute(input, ctx).catch(() => 'fallback') };
test('wrong fallback', { trials: 3 }, async ({ run }) => {
  expect((await run(agent, { input: '/404' })).output).toBe('right');
});
test('rejected', { trials: 3 }, async ({ run }) => { await run(model, { input: '/404' }); });
`,
      );
    }
    const inFolder = (folder: string, ...flags: string[]) => runReports(sandbox, 'handled', { folder, flags });
    [passing, failing, unmasked, ...masked] = await Promise.all([
      run('passing'),
      run('failing'),
      inFolder('unmasked'),
      inFolder('unansweredCalls'),
      inFolder('unansweredCalls', '--verbose'),
    ]);
  }, 60_000);
  afterAll(() => sandbox?.remove());

  const unanswered = (trial: number) =>
    `NOTE no model reply in an execution of trial ${trial}: 0 of 1 live model call answered`;
  const attempts = (item: RunReport['cases'][number]) => item.report!.trials.flatMap((trial) => trial.attempts);

  test('19 of 20 trials still pass at 0.95, and every format names the silent one', () => {
    expect(passing.code).toBe(0);
    const item = caseOf(passing, '19 of 20');
    expect(item).toMatchObject({ verdict: 'pass', report: { passed: 19, failed: 1, errors: 0, passRate: 0.95 } });
    expect(block(passing, '19 of 20')).toContain(unanswered(7));
    expect(passing.xml).toContain(unanswered(7));
    const [silent, ...others] = attempts(item).filter((attempt) => attempt.unansweredCalls);
    expect(others).toEqual([]);
    expect(silent).toMatchObject({
      failure: { stage: 'model-call', kind: 'timeout', replies: 0 },
      unansweredCalls: [{ executionId: silent!.records[0]!.id, calls: 1, replies: 0 }],
    });
    expect(block(passing, 'one wrong answer').join('\n')).not.toMatch(/NOTE|No reply/);
  });

  test('95 of 100 trials pass at 0.9, with four wrong answers and one silent trial', () => {
    const item = caseOf(passing, '95 of 100');
    expect(item).toMatchObject({
      verdict: 'pass',
      report: {
        passed: 95,
        failed: 5,
        errors: 0,
        passRate: 0.95,
        conclusiveSuccessInterval: { successes: 95, total: 100 },
      },
    });
    expect(attempts(item)).toHaveLength(100);
    expect(block(passing, '95 of 100').filter((line) => line.startsWith('NOTE'))).toEqual([unanswered(42)]);
    expect(passing.xml).toContain(unanswered(42));
    const silent = item.report!.trials.filter((trial) => trial.attempts.some((attempt) => attempt.failure));
    expect(silent.map(({ trial }) => trial)).toEqual([42]);
  });

  test('a fallback and a retry pass, and say what happened', () => {
    expect(block(passing, 'PASS fallback')[1]).toBe(
      'NOTE no model reply in an execution: 0 of 1 live model call answered',
    );
    expect(attempts(caseOf(passing, 'recovers')).map(({ verdict, failure }) => [verdict, failure?.status])).toEqual([
      ['error', 503],
      ['pass', undefined],
    ]);
    expect(block(passing, 'PASS recovers')).toContain(noReply('rejected with HTTP 503') + ' (attempt 1 of 2)');
  });

  test('no format has a secret of the error or its cause, and each has the diagnostic', () => {
    expect(failing.code).toBe(1);
    const why = noReply('rejected with HTTP 404');
    const reader = JSON.stringify(parseReport(JSON.parse(failing.json)));
    for (const output of [failing.text, failing.xml, failing.json, reader, passing.text, passing.xml, passing.json]) {
      expect(output).not.toContain(outer);
      expect(output).not.toContain(nested);
    }
    expect(failing.text).toContain(why);
    // In the body of <failure>, which CI shows, and next to the rest of the text. Valid XML has no bare "<&>".
    expect(failing.xml.match(/<failure type="fail">([^<]*)<\/failure>/)![1]).toContain(why);
    expect(failing.xml.match(/<system-out>([^<]*)<\/system-out>/)![1]).toContain(why);
    expect(failing.xml).toContain('HTTP error &lt;&amp;&gt; [REDACTED]');
    for (const source of [failing.report.cases[0]!.report!.trials, parseReport(failing.report).cases[0]!.trials])
      expect(source[0]!.attempts[0]!.failure).toEqual({
        stage: 'model-call',
        kind: 'rejected',
        status: 404,
        replies: 0,
      });
  });

  test('a wrong fallback fails as before when its evidence is masked', async () => {
    const note = 'NOTE no model reply in an execution of trials 1, 2, 3: 0 of 1 live model call answered';
    expect(block(unmasked, 'wrong fallback')).toContain(note);
    expect(block(unmasked, 'wrong fallback').filter((line) => /^Trials? [\d, ]+ fail/.test(line))).toHaveLength(1);
    for (const output of [unmasked, ...masked]) {
      expect(output.code).toBe(1);
      expect(output.text).not.toMatch(/Unhandled|TypeError/);
      const saved = await loadReport(output.path);
      expect(saved.cases.map(({ name, verdict, counts }) => [name, verdict, counts.failed])).toEqual([
        ['wrong fallback', 'fail', 3],
        ['rejected', 'fail', 3],
      ]);
      for (const text of [output.text, output.xml]) {
        expect(text).toMatch(/Expected +("|&quot;)right/);
        // What ended an attempt is another field, which this mask leaves alone.
        expect(text).toContain(noReply('rejected with HTTP 404'));
      }
      for (const text of [output.text, output.xml, output.json, JSON.stringify(saved)])
        expect(text).not.toMatch(new RegExp(outer + '|' + nested));
      for (const { unansweredCalls } of saved.cases.flatMap(({ trials }) => trials.flatMap(({ attempts }) => attempts)))
        expect(unansweredCalls?.length).toBe(output === unmasked ? 1 : undefined);
    }
    for (const { text, xml } of masked) expect(text + xml).not.toContain('NOTE');
  });
});
