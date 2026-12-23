import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineAdapter, defineJudge, runAgent, runTrials, type Criterion, type Evaluator } from '../src/index.js';
import { assertionScope } from '../src/matchers.js';
import { fingerprint, type Metadata } from '../src/records.js';
import { redactRecord, type Redaction } from '../src/redaction.js';
import { pairReports, runConditions, type CasePair, type PairOptions } from '../src/report-pairing.js';
import { parseReport } from '../src/report-reader.js';
import { createCliSandbox, type CliSandbox } from './support/cli-sandbox.js';

/** A judge that passes output starting with "good". */
const evaluator = (model: string): Evaluator => ({
  async evaluate(record, criterion) {
    return {
      verdict: String(record.output).startsWith('good') ? 'pass' : 'fail',
      criterion: criterion.criterion,
      explanation: 'Read the answer.',
      evidence: [{ eventId: record.events.at(-1)!.id }],
      evaluator: { provider: 'local', model },
    };
  },
});
const judge = (instructions = 'Be fair.', model = 'judge-1') =>
  defineJudge({ name: 'tone', instructions, evaluator: evaluator(model) });

interface CaseSpec {
  id?: string;
  name?: string;
  inputs?: unknown[];
  model?: string | null;
  modelVersion?: string;
  adapter?: string;
  /** Null for a test without a fixture. */
  fixture?: unknown;
  judge?: Evaluator | null;
  rubric?: string | Criterion;
  task?: string;
  redaction?: Redaction;
  /** The answer of each trial. An Error is thrown by the agent, before anything is judged. */
  answers?: (string | Error)[];
  config?: string;
  /** Metadata such as the commit. */
  metadata?: Partial<Metadata>;
  /** The commit of each input's run, for a test whose agents have their own. */
  commits?: (string | null)[];
}
/** Runs a case through the real trials, agent and matcher, and gives it as a report holds it. */
async function savedCase(spec: CaseSpec = {}) {
  const { id = 'case', name = id, inputs = ['question'], model = 'model-a', adapter = 'desk' } = spec;
  const { fixture = { q: 1 }, rubric = 'Is polite', answers = ['good'], config = 'config' } = spec;
  const report = await runTrials(
    async (env) => {
      const answer = answers[env.trial - 1]!;
      const agent = defineAdapter({
        name: adapter,
        capabilities: { tools: 'complete', models: 'complete' },
        execute: () => {
          if (answer instanceof Error) throw answer;
          return answer;
        },
      });
      const { task, redaction } = spec;
      await assertionScope.run({ findings: env.findings, task, redaction }, async () => {
        for (const [index, input] of inputs.entries()) {
          const metadata = {
            requestedModel: model,
            modelVersion: spec.modelVersion ?? null,
            testHash: 'test',
            ...spec.metadata,
            ...(spec.commits && { gitCommit: spec.commits[index]!, gitDirty: false }),
          };
          const record = await runAgent(agent, { input, metadata }).catch((error) => {
            env.records.push(error.execution);
            throw error;
          });
          env.records.push(record);
          if (spec.judge !== null) await expect(record).toMeetCriterion(rubric, spec.judge ?? judge());
          else expect(record.output).toMatch(/^good/);
        }
      });
    },
    { trials: answers.length },
  );
  const fixtureHash = fixture === null ? null : fingerprint(fixture);
  return {
    id,
    idSource: 'stable',
    name,
    location: 'a.circuit.test.ts:1',
    verdict: report.verdict,
    message: '',
    report: { ...report, testId: id, fixtureHash, configHash: config },
  };
}
type RawCase = Omit<Awaited<ReturnType<typeof savedCase>>, 'report'> & { report?: any };
const saved = (...cases: RawCase[]) =>
  parseReport(JSON.parse(JSON.stringify({ version: 2, exitCode: 0, errors: [], cases })));

async function pair(before: CaseSpec, after: CaseSpec, options?: PairOptions): Promise<CasePair> {
  const [left, right] = await Promise.all([savedCase(before), savedCase(after)]);
  const { pairs, summary } = pairReports(saved(left), saved(right), options);
  expect(pairs).toHaveLength(1);
  // Only a matched pair may reach the aggregate.
  expect(summary.before.trials.planned > 0).toBe(pairs[0]!.status === 'matched');
  return pairs[0]!;
}

describe('experiment variables', () => {
  it('keeps a pair when only the declared model differs, and says so', async () => {
    const result = await pair({ model: 'model-a' }, { model: 'model-b' }, { experiment: ['requestedModel'] });
    expect(result).toMatchObject({ status: 'matched', reasons: [], allowed: ['requestedModel'] });
    expect(result.fingerprints.before!.requestedModel).toEqual(['model-a']);
    expect(result.fingerprints.after!.requestedModel).toEqual(['model-b']);
  });

  it('allows another model version with another model, but not alone', async () => {
    const versions = [{ modelVersion: 'v1' }, { modelVersion: 'v2', model: 'model-b' }] as const;
    const both = await pair(...versions, { experiment: ['requestedModel'] });
    expect(both).toMatchObject({ status: 'matched', allowed: ['requestedModel', 'modelVersion'] });
    const alone = await pair({ modelVersion: 'v1' }, { modelVersion: 'v2' });
    expect(alone).toMatchObject({ status: 'changed', reasons: [{ field: 'modelVersion', problem: 'changed' }] });
  });

  it('keeps a pair whose fixture holds the model when both are declared', async () => {
    const before = { model: 'model-a', fixture: { q: 1, model: 'model-a' } };
    const after = { model: 'model-b', fixture: { q: 1, model: 'model-b' } };
    const declared = await pair(before, after, { experiment: ['requestedModel', 'fixture'] });
    expect(declared).toMatchObject({ status: 'matched', allowed: ['fixture', 'requestedModel'] });
    expect(declared.fingerprints.before!.fixture).not.toEqual(declared.fingerprints.after!.fixture);
    // A hash can't show that only the model in it changed.
    const undeclared = await pair(before, after, { experiment: ['requestedModel'] });
    expect(undeclared).toMatchObject({ status: 'changed', reasons: [{ field: 'fixture', problem: 'changed' }] });
    // The input is still checked.
    const other = await pair(before, { ...after, inputs: ['else'] }, { experiment: ['requestedModel', 'fixture'] });
    expect(other).toMatchObject({ status: 'changed', reasons: [{ field: 'input', problem: 'changed' }] });
  });

  it('excludes a difference that was not declared', async () => {
    const result = await pair({ model: 'model-a', adapter: 'one' }, { model: 'model-b', adapter: 'two' });
    expect(result.status).toBe('changed');
    expect(result.reasons).toEqual([
      { field: 'adapter', problem: 'changed' },
      { field: 'requestedModel', problem: 'changed' },
    ]);
  });

  it('refuses a name that is no variable, such as the judge', async () => {
    const report = saved(await savedCase());
    for (const name of ['judge', 'input', 'model'])
      expect(() => pairReports(report, report, { experiment: [name as never] })).toThrow(
        `Unknown experiment variable "${name}". Use fixture, mode,`,
      );
  });
});

describe('conditions that have to be equal', () => {
  it.each<[string, CaseSpec, CaseSpec]>([
    ['input', {}, { inputs: ['another question'] }],
    ['input', {}, { inputs: ['question', 'and another'] }],
    ['rubric', {}, { rubric: 'Is short' }],
    ['rubric', {}, { rubric: { criterion: 'Is polite', passWhen: 'It says please.' } }],
    ['judge', {}, { judge: judge('Be strict.') }],
    ['judge', {}, { judge: judge(undefined, 'judge-2') }],
    ['fixture', {}, { fixture: { q: 2 } }],
    ['task', { task: 'say red' }, { task: 'say blue' }],
    ['task', {}, { task: 'say blue' }],
  ])('names a changed %s, and only that', async (field, before, after) => {
    const experiment = ['requestedModel'] as const;
    expect(await pair(before, after, { experiment })).toMatchObject({
      status: 'changed',
      reasons: [{ field, problem: 'changed' }],
    });
  });

  it('counts a removed judge as a change when the test ran to the end', async () => {
    const { reasons } = await pair({}, { judge: null });
    expect(reasons).toEqual([
      { field: 'rubric', problem: 'changed' },
      { field: 'judge', problem: 'changed' },
    ]);
  });

  it('is uncertain when a trial stopped before the rest of the inputs or the judge', async () => {
    const stopped = await pair({ inputs: ['one', 'two'] }, { inputs: ['one', 'two'], answers: [Error('crash')] });
    expect(stopped.status).toBe('uncertain');
    expect(stopped.reasons).toEqual([
      { field: 'input', problem: 'unknown' },
      { field: 'rubric', problem: 'unknown' },
      { field: 'judge', problem: 'unknown' },
    ]);
    // One full trial is enough to know them all.
    const recovered = await pair({ answers: ['good', 'good'] }, { answers: [Error('crash'), 'good'] });
    expect(recovered.status).toBe('matched');
  });

  it('compares the first judge of an appealed verdict', async () => {
    const plain = await savedCase();
    const appealed = structuredClone(plain);
    const { evaluation } = appealed.report.trials[0]!.attempts[0]!.findings[0]! as { evaluation: any };
    const { verdict, explanation, evidence, evaluator } = evaluation;
    evaluation.appeal = { status: 'upheld', original: { verdict, explanation, evidence, evaluator } };
    evaluation.evaluator = { provider: 'local', model: 'appeals' };
    expect(pairReports(saved(plain), saved(appealed)).pairs[0]!.status).toBe('matched');
  });

  it('notes other settings and another test file without excluding the pair', async () => {
    const [left, right] = await Promise.all([savedCase(), savedCase({ config: 'other' })]);
    const [record] = right.report.trials[0]!.attempts[0]!.records as any[];
    right.report.trials[0]!.attempts[0]!.records[0] = {
      ...record,
      provenance: { ...record.provenance, testHash: 'edited' },
    };
    expect(pairReports(saved(left), saved(right)).pairs[0]).toMatchObject({
      status: 'matched',
      noted: ['config', 'test'],
    });
  });
});

/** A run of a trial: its input, and optionally the model, as `left:A`. */
type Trial = { runs: string[]; pass?: boolean };
/** A case whose trials ran these inputs. Built on a real case, whose record is copied for each run. */
async function workloadCase(trials: Trial[]) {
  const item = JSON.parse(JSON.stringify(await savedCase({ judge: null }))) as RawCase;
  const [attempt] = item.report.trials[0].attempts;
  const record = attempt.records[0];
  item.report.planned = trials.length;
  item.report.trials = trials.map(({ runs, pass = true }, index) => {
    const verdict = pass ? 'pass' : 'fail';
    const records = runs.map((run, position) => {
      const [input, model = null] = run.split(':');
      // One after the other, a second apart.
      const time = new Date(Date.UTC(2026, 0, 1, 0, 0, position)).toISOString();
      const events = record.events.map((event: any, i: number) => ({
        ...event,
        timestamp: time,
        ...(i ? {} : { input }),
      }));
      return {
        ...record,
        input,
        events,
        startedAt: time,
        finishedAt: time,
        provenance: { ...record.provenance, requestedModel: model },
      };
    });
    return { trial: index + 1, verdict, attempts: [{ ...attempt, verdict, records }] };
  });
  return item;
}
const each = (inputs: string, ...failed: number[]): Trial[] =>
  inputs.split(' ').map((input, i) => ({ runs: [input], pass: !failed.includes(i) }));
const once = (inputs: string, pass = true): Trial[] => [{ runs: inputs.split(' '), pass }];

describe('how the inputs were run', () => {
  async function compare(before: Trial[], after: Trial[], options?: PairOptions) {
    const [left, right] = await Promise.all([workloadCase(before), workloadCase(after)]);
    return pairReports(saved(left), saved(right), options);
  }
  const changed = [{ field: 'workload', problem: 'changed' }];
  const unknown = [{ field: 'workload', problem: 'unknown' }];
  const swapped = [once('left:A right:B'), once('left:B right:A')] as const;

  it.each<[string, Trial[], Trial[], object[]]>([
    ['another share of the same inputs', each('easy hard hard', 1, 2), each('easy easy hard', 2), changed],
    ['the same, within one trial', once('easy hard hard'), once('easy easy hard'), changed],
    ['another order', once('write check'), once('check write'), changed],
    ['another order, also when the trial failed', once('write check', false), once('check write'), changed],
    ['the same trials in another order', each('easy hard hard', 1, 2), each('hard easy hard', 0, 2), []],
    ['a balanced workload that was repeated', each('easy hard'), each('easy hard hard easy'), []],
    ['one that was repeated unevenly', each('easy hard'), each('easy hard easy'), changed],
    ['a trial that stopped where another went on', once('a a'), [...once('a a'), ...once('a', false)], []],
    ['a side where every trial stopped', once('a a'), once('a', false), unknown],
    ['a passing trial with fewer runs', once('a a'), once('a'), changed],
    // It could have gone on to either, and only `a c` makes the shares equal.
    [
      'a failed trial that fits more than one way',
      [...once('a b'), ...once('a c'), ...once('a', false)],
      [...once('a b'), ...once('a c'), ...once('a c')],
      [],
    ],
    ['swapped models', ...swapped, [{ field: 'requestedModel', problem: 'reassigned' }]],
    ['a model that is only known for some runs', once('left:A right:A'), once('left:A right'), []],
  ])('compares %s', async (_, before, after, reasons) => {
    for (const { pairs, summary } of [await compare(before, after), await compare(after, before)]) {
      expect(pairs[0]!.reasons).toEqual(reasons);
      expect(pairs[0]!.status).toBe(!reasons.length ? 'matched' : reasons === unknown ? 'uncertain' : 'changed');
      expect(summary.cases.matched).toBe(reasons.length ? 0 : 1);
    }
  });

  it('allows a swapped model that was declared, and still checks the rest', async () => {
    const experiment = ['requestedModel'] as const;
    const declared = await compare(...swapped, { experiment });
    expect(declared.pairs[0]).toMatchObject({ status: 'matched', allowed: ['requestedModel'] });
    const other = await compare(once('left:A right:A'), once('left:B right:B'), { experiment });
    expect(other.pairs[0]).toMatchObject({ status: 'matched', allowed: ['requestedModel'] });
    const reordered = await compare(once('left:A right:A'), once('right:B left:B'), { experiment });
    expect(reordered.pairs[0]).toMatchObject({ status: 'changed', reasons: changed });
  });

  it('finds a combination that moved although each field alone looks the same', async () => {
    const cases = await Promise.all([workloadCase(each('q:A q:B q:A q:B')), workloadCase(each('q:A q:B q:A q:B'))]);
    const seeds = [
      [1, 2, 1, 2],
      [1, 1, 2, 2],
    ];
    cases.forEach((item, side) =>
      item.report.trials.forEach((trial: any, i: number) => {
        trial.attempts[0].records[0].provenance.seed = seeds[side]![i];
      }),
    );
    expect(pairReports(saved(cases[0]!), saved(cases[1]!)).pairs[0]).toMatchObject({
      status: 'changed',
      reasons: [{ field: 'workload', problem: 'reassigned' }],
    });
  });

  describe('with runs that overlapped', () => {
    /** Makes the runs from this position on overlap. The ones before it still follow each other. */
    function overlapFrom(item: RawCase, position: number) {
      for (const record of item.report.trials[0].attempts[0].records.slice(position))
        record.finishedAt = new Date(Date.parse(record.startedAt) + 5000).toISOString();
      return item;
    }
    async function compareFrom(position: number, before: Trial[], after: Trial[], options?: PairOptions) {
      const cases = await Promise.all([workloadCase(before), workloadCase(after)]);
      const [left, right] = cases.map((item) => saved(overlapFrom(item, position)));
      return pairReports(left!, right!, options).pairs[0]!;
    }

    it('ignores their order', async () => {
      expect((await compareFrom(0, once('a b'), once('b a'))).status).toBe('matched');
    });

    it('still compares the order of the other runs', async () => {
      const sameStart = await compareFrom(2, once('write check a b'), once('write check b a'));
      expect(sameStart.status).toBe('matched');
      const result = await compareFrom(2, once('write check a b'), once('check write a b'));
      expect(result).toMatchObject({ status: 'changed', reasons: changed });
    });

    it('finds the counterparts when a run without a model fits several', async () => {
      const cases = await Promise.all([workloadCase(once('q:A q:B q:B')), workloadCase(once('q q:A q:B'))]);
      for (const item of cases)
        overlapFrom(item, 0).report.trials[0].attempts[0].records.forEach((record: any, i: number) => {
          record.provenance = { ...record.provenance, promptHash: `prompt-${i}` };
        });
      const [left, right] = cases.map((item) => saved(item));
      // The prompts list the run without a model first, where taking the first that fits would use it up.
      expect(pairReports(left!, right!, { experiment: ['promptHash'] }).pairs[0]).toMatchObject({
        reasons: [],
        status: 'matched',
      });
    });
  });

  it("doesn't call a field that excludes the pair unverified as well", async () => {
    const { pairs } = await compare(once('left:A right:B other'), once('left:B right:A other'));
    expect(pairs[0]!.reasons).toEqual([{ field: 'requestedModel', problem: 'reassigned' }]);
    expect(pairs[0]!.unverified).not.toContain('requestedModel');
  });

  it('counts only the last attempt of a retried trial, and shows shares without inputs', async () => {
    const [plain, retried] = await Promise.all([workloadCase(each('one two two')), workloadCase(each('one two two'))]);
    const [first] = retried.report.trials[0].attempts;
    retried.report.trials[0].attempts.unshift({ ...first, verdict: 'error' });
    const [result] = pairReports(saved(plain), saved(retried)).pairs;
    expect(result!.status).toBe('matched');
    expect(result!.fingerprints.after!.workload).toEqual([
      expect.stringMatching(/^1\/3 [a-f0-9]{64}$/),
      expect.stringMatching(/^2\/3 [a-f0-9]{64}$/),
    ]);
  });
});

describe('missing evidence', () => {
  it('is uncertain when one report lacks a fingerprint', async () => {
    expect(await pair({ fixture: null }, {})).toMatchObject({
      status: 'uncertain',
      reasons: [{ field: 'fixture', problem: 'unknown' }],
    });
    expect(await pair({ model: null }, {})).toMatchObject({
      status: 'uncertain',
      reasons: [{ field: 'requestedModel', problem: 'unknown' }],
    });
  });

  it('lists what neither report has', async () => {
    const result = await pair({ fixture: null }, { fixture: null });
    expect(result.status).toBe('matched');
    expect(result.unverified).toEqual(expect.arrayContaining(['fixture', 'agentHash', 'promptHash']));
    expect(result.unverified).not.toContain('requestedModel');
  });

  it('is uncertain without an agent run', async () => {
    const report = parseReport(JSON.parse(readFileSync(new URL('fixtures/report-v2.json', import.meta.url), 'utf8')));
    const { pairs } = pairReports(report, report);
    const status = (name: string) => pairs.filter((item) => item.name === name).map((item) => item.status);
    expect(status('blocked')).toEqual(['uncertain']);
    expect(status('fails before a run')).toEqual(['uncertain']);
    expect(status('single attempts')).toEqual(['matched']);
  });

  it('pairs the same tests across report versions', () => {
    const [one, two] = [1, 2].map((version) =>
      parseReport(JSON.parse(readFileSync(new URL(`fixtures/report-v${version}.json`, import.meta.url), 'utf8'))),
    );
    const { pairs } = pairReports(one!, two!);
    expect(pairs.filter((item) => item.status === 'matched').map((item) => item.name)).toEqual([
      'single attempts',
      'passes on retry',
      'empty output',
    ]);
  });

  it("doesn't take two redacted inputs for the same one", async () => {
    const secret = async (value: string) => {
      const item = await savedCase({ inputs: [{ password: value }] });
      return saved(redactRecord(item) as typeof item);
    };
    const [pairOf] = pairReports(await secret('one'), await secret('two')).pairs;
    expect(pairOf).toMatchObject({ status: 'uncertain', reasons: [{ field: 'input', problem: 'redacted' }] });
  });

  it("doesn't take two redacted rubrics for the same one, also with a judge", async () => {
    const [left, right] = await Promise.all(
      ['one', 'two'].map(async (value) => {
        const item = await savedCase({ rubric: `Mentions password: ${value}` });
        return saved(redactRecord(item) as typeof item);
      }),
    );
    expect(pairReports(left!, right!).pairs[0]).toMatchObject({
      status: 'uncertain',
      reasons: [{ field: 'rubric', problem: 'redacted' }],
    });
  });

  it("doesn't take two redacted tool definitions for the same ones", async () => {
    const [left, right] = await Promise.all(
      ['string', 'number'].map(async (type) => {
        const item = await savedCase();
        const { records } = item.report.trials[0]!.attempts[0]! as { records: any[] };
        const toolDefinitions = { login: { properties: { token: { type } } } };
        records[0] = { ...records[0], provenance: { ...records[0].provenance, toolDefinitions } };
        return saved(redactRecord(item) as typeof item);
      }),
    );
    expect(pairReports(left!, right!).pairs[0]).toMatchObject({
      status: 'uncertain',
      reasons: [{ field: 'toolDefinitions', problem: 'redacted' }],
    });
    const declared = pairReports(left!, right!, { experiment: ['toolDefinitions'] }).pairs[0]!;
    expect(declared.status).toBe('matched');
    expect(declared.unverified).toContain('toolDefinitions');
  });

  it('says when no trial got as far as a judge', async () => {
    const crash = { answers: [Error('crash')] };
    const both = await pair({ ...crash, rubric: 'Is short' }, crash);
    const one = await pair({ judge: null }, crash);
    for (const { status, unverified } of [both, one]) {
      expect(status).toBe('matched');
      expect(unverified).toEqual(expect.arrayContaining(['rubric', 'judge']));
    }
    const { unverified } = await pair({ judge: null }, { judge: null });
    expect(unverified).not.toContain('rubric');
    expect(unverified).not.toContain('judge');
  });

  it("treats a report without the judge's task as unknown, not as a test without one", async () => {
    const [told, untold] = await Promise.all([savedCase({ task: 'say red' }), savedCase()]);
    const old = structuredClone(untold);
    // As written before 0.44.0.
    for (const { findings } of old.report.trials[0]!.attempts) delete (findings[0] as any).evaluation.taskFingerprint;
    for (const known of [told, untold])
      expect(pairReports(saved(old), saved(known)).pairs[0]).toMatchObject({
        status: 'uncertain',
        reasons: [{ field: 'task', problem: 'unknown' }],
      });
    const [both] = pairReports(saved(old), saved(old)).pairs;
    expect(both).toMatchObject({ status: 'matched' });
    expect(both!.unverified).toContain('task');
    expect(pairReports(saved(untold), saved(untold)).pairs[0]!.unverified).not.toContain('task');
  });

  it("doesn't take two redacted tasks for the same one, and never saves the text", async () => {
    const [left, right] = await Promise.all(
      ['amber', 'olive'].map((secret) => savedCase({ task: `say ${secret}`, redaction: { secrets: [secret] } })),
    );
    expect(JSON.stringify(left)).not.toMatch(/amber|say/);
    expect(pairReports(saved(left!), saved(right!)).pairs[0]).toMatchObject({
      status: 'uncertain',
      reasons: [{ field: 'task', problem: 'redacted' }],
    });
  });

  it('still says that a task was redacted when another verdict has no fingerprint', async () => {
    const [left, right] = await Promise.all(
      ['amber', 'olive'].map(async (secret) => {
        const item = await savedCase({ task: `say ${secret}`, redaction: { secrets: [secret] } });
        const { findings } = item.report.trials[0]!.attempts[0]!;
        // As from a custom matcher that calls `evaluate` itself.
        const { taskFingerprint, ...evaluation } = findings[0]!.evaluation!;
        expect(taskFingerprint).toMatchObject({ redacted: true });
        findings.push({ ...findings[0]!, evaluation });
        return saved(item);
      }),
    );
    expect(pairReports(left!, right!).pairs[0]).toMatchObject({
      status: 'uncertain',
      reasons: [{ field: 'task', problem: 'redacted' }],
    });
  });

  it('says when an evaluator has no judge hash', async () => {
    const plain = { judge: evaluator('judge-1') };
    const result = await pair(plain, plain);
    expect(result.status).toBe('matched');
    expect(result.unverified).toContain('judge');
    expect((await pair({}, {})).unverified).not.toContain('judge');
  });

  it('uses the fixture of a judge test, which runs no agent', async () => {
    const [left, right, other] = await Promise.all([savedCase(), savedCase(), savedCase({ fixture: { q: 2 } })]);
    for (const item of [left, right, other]) item.report.trials[0]!.attempts[0]!.records.length = 0;
    expect(pairReports(saved(left), saved(right)).pairs[0]!.status).toBe('matched');
    expect(pairReports(saved(left), saved(other)).pairs[0]!.status).toBe('changed');
  });
});

describe('identity', () => {
  it('never pairs by name', async () => {
    const [left, right] = await Promise.all([
      savedCase({ id: 'a', name: 'same' }),
      savedCase({ id: 'b', name: 'same' }),
    ]);
    expect(pairReports(saved(left), saved(right)).pairs.map(({ id, status }) => [id, status])).toEqual([
      ['a', 'removed'],
      ['b', 'added'],
    ]);
    const renamed = pairReports(saved(left), saved({ ...left, name: 'new name' })).pairs;
    expect(renamed).toMatchObject([{ status: 'matched', name: 'new name' }]);
  });

  it('is uncertain about every case with a duplicate ID', async () => {
    const item = await savedCase();
    const { pairs, summary } = pairReports(saved(item, item), saved(item));
    expect(pairs).toHaveLength(3);
    for (const entry of pairs) {
      expect(entry).toMatchObject({ status: 'uncertain', reasons: [{ field: 'id', problem: 'duplicate' }] });
      expect(entry.before && entry.after).toBeUndefined();
    }
    expect(summary).toMatchObject({ cases: { uncertain: 3, matched: 0 }, passRateChange: null });
  });

  it("is uncertain about the runner's own IDs, even when they are equal", async () => {
    const item = { ...(await savedCase()), idSource: 'vitest' };
    const { pairs } = pairReports(saved(item), saved(item));
    expect(pairs.map(({ status, reasons }) => [status, reasons])).toEqual(
      Array(2).fill(['uncertain', [{ field: 'id', problem: 'unstable' }]]),
    );
  });
});

describe('stricter comparisons', () => {
  const code = { gitCommit: 'aaa', gitDirty: false, lockHash: 'lock' };
  /** Changes what no option sets: Circuit's version on every record. */
  function withFramework(item: Awaited<ReturnType<typeof savedCase>>, framework: string) {
    const copy = JSON.parse(JSON.stringify(item)) as RawCase;
    for (const { attempts } of copy.report.trials)
      for (const { records } of attempts) for (const record of records) record.provenance.framework = framework;
    return copy;
  }

  it('keeps a pair by default, and names each condition that changed on its own', async () => {
    const [base, edited, configured, relocked, moved] = await Promise.all([
      savedCase({ metadata: code }),
      savedCase({ metadata: { ...code, testHash: 'edited' } }),
      savedCase({ metadata: code, config: 'other' }),
      savedCase({ metadata: { ...code, lockHash: 'other' } }),
      savedCase({ metadata: { ...code, gitCommit: 'bbb' } }),
    ]);
    const variants = { test: edited, config: configured, lockfile: relocked, commit: moved };
    for (const [field, after] of Object.entries({ ...variants, framework: withFramework(base, '0.0.1') })) {
      const { pairs, conditions } = pairReports(saved(base), saved(after));
      expect(pairs[0]).toMatchObject({ status: 'matched', reasons: [], noted: [field] });
      expect(pairs[0]!.unverified).not.toContain(field);
      for (const [name, condition] of Object.entries(conditions))
        expect(condition).toMatchObject(
          name === field ? { changed: ['case'], unknown: [], same: 0 } : { changed: [], unknown: [], same: 1 },
        );
      // Each can be required alone, and then only it excludes the pair.
      const strict = pairReports(saved(base), saved(after), { require: { [field]: 'unchanged' } });
      expect(strict.pairs[0]).toMatchObject({ status: 'changed', reasons: [{ field, problem: 'changed' }], noted: [] });
      expect(strict.summary).toMatchObject({ cases: { matched: 0, changed: 1 }, passRateChange: null });
      expect(strict.conditions).toEqual(conditions);
      const others = Object.fromEntries(
        runConditions.filter((name) => name !== field).map((name) => [name, 'verified']),
      );
      expect(pairReports(saved(base), saved(after), { require: others }).pairs[0]!.status).toBe('matched');
    }
    const { commit } = pairReports(saved(base), saved(moved)).conditions;
    expect([commit.before, commit.after]).toEqual([['aaa'], ['bbb']]);
  });

  it.each<[string, Partial<Metadata>, Partial<Metadata>, 'same' | 'changed' | 'unknown']>([
    ['no commit on one side', code, { ...code, gitCommit: null }, 'unknown'],
    ['no commit on either side', { ...code, gitCommit: null }, { ...code, gitCommit: null }, 'unknown'],
    ['one commit, clean', code, code, 'same'],
    ['one commit with changes on both sides', { ...code, gitDirty: true }, { ...code, gitDirty: true }, 'unknown'],
    ['one commit, with changes on one side', code, { ...code, gitDirty: true }, 'changed'],
    ['one commit, from a report without the state of the files', { gitCommit: 'aaa' }, code, 'unknown'],
    ['two commits, whatever the state of the files', { gitCommit: 'bbb' }, { ...code, gitDirty: true }, 'changed'],
  ])('compares %s', async (_, before, after, result) => {
    const [left, right] = (await Promise.all([savedCase({ metadata: before }), savedCase({ metadata: after })])).map(
      (item) => saved(item),
    );
    const { pairs, conditions } = pairReports(left!, right!);
    expect(pairs[0]!.status).toBe('matched');
    expect(pairs[0]!.noted.includes('commit')).toBe(result === 'changed');
    expect(pairs[0]!.unverified.includes('commit')).toBe(result === 'unknown');
    expect(conditions.commit).toMatchObject({
      changed: result === 'changed' ? ['case'] : [],
      unknown: result === 'unknown' ? ['case'] : [],
      same: result === 'same' ? 1 : 0,
    });
    const status = (level: 'unchanged' | 'verified') =>
      pairReports(left!, right!, { require: { commit: level } }).pairs[0]!.status;
    expect(status('unchanged')).toBe(result === 'changed' ? 'changed' : 'matched');
    expect(status('verified')).toBe({ same: 'matched', changed: 'changed', unknown: 'uncertain' }[result]);
  });

  it('finds a new commit among several runs, although another run has none', async () => {
    const inputs = ['one', 'two', 'three'];
    const whole = { inputs, commits: ['aaa', 'aaa', 'aaa'] };
    const gap = { inputs, commits: ['aaa', 'bbb', null] };
    const options = { require: { commit: 'unchanged' } } as const;
    const changed = { status: 'changed', reasons: [{ field: 'commit', problem: 'changed' }] };
    expect(await pair(whole, gap, options)).toMatchObject(changed);
    expect(await pair(gap, whole, options)).toMatchObject(changed);
    // With a gap on both sides, the missing value may be the one that the other report has.
    const other = { inputs, commits: ['aaa', null, 'aaa'] };
    expect(await pair(other, gap, options)).toMatchObject({ status: 'matched', noted: [], reasons: [] });
  });

  it("doesn't take a commit that no trial reached for a change", async () => {
    const inputs = ['one', 'two'];
    const whole = { inputs, commits: ['aaa', 'bbb'] };
    const stopped = { ...whole, answers: [Error('down')] };
    const options = { require: { commit: 'unchanged' } } as const;
    for (const result of [await pair(whole, stopped, options), await pair(stopped, whole, options)]) {
      expect(result).toMatchObject({ status: 'uncertain', noted: [] });
      expect(result.unverified).toContain('commit');
    }
    // A trial that ran to the end shows that the second commit is gone.
    const moved = await pair(whole, { inputs, commits: ['aaa', 'aaa'] }, options);
    expect(moved).toMatchObject({ status: 'changed', reasons: [{ field: 'commit', problem: 'changed' }] });
  });

  it('can require a value that is only listed as unverified by default', async () => {
    const options = { require: { agentHash: 'verified', commit: 'verified' } } as const;
    const result = await pair({}, {}, options);
    expect(result).toMatchObject({
      status: 'uncertain',
      reasons: [
        { field: 'agentHash', problem: 'unknown' },
        { field: 'commit', problem: 'unknown' },
      ],
    });
    expect(result.unverified).toContain('promptHash');
    expect(result.unverified).not.toContain('agentHash');
    const metadata = { ...code, agentHash: 'agent' };
    expect((await pair({ metadata }, { metadata }, options)).status).toBe('matched');
  });

  it('takes a threshold change out of the summary only when asked', async () => {
    const [strict, loose] = await Promise.all(
      [1, 0.5].map(async (minPassRate) => {
        const item = await savedCase({ answers: ['good', 'bad'], config: `rate ${minPassRate}` });
        const verdict = minPassRate === 1 ? 'fail' : 'pass';
        const message = verdict === 'fail' ? '1/2 passed.' : '';
        return saved({ ...item, verdict, message, report: { ...item.report, verdict, minPassRate } });
      }),
    );
    const open = pairReports(strict!, loose!);
    expect(open.pairs[0]!.noted).toEqual(['config']);
    expect(open.summary).toMatchObject({ before: { passRate: 0.5 }, after: { passRate: 0.5 }, passRateChange: 0 });
    const closed = pairReports(strict!, loose!, { require: { config: 'unchanged' } });
    expect(closed.summary).toMatchObject({ cases: { changed: 1 }, after: { trials: { planned: 0 } } });
    expect(closed.summary.passRateChange).toBeNull();
  });

  it('refuses a requirement that would do nothing or contradict the experiment', () => {
    const run = (options: object) => () => pairReports(saved(), saved(), options);
    expect(run({ require: { comit: 'unchanged' } })).toThrow('Can\'t require "comit". Use config, test, framework,');
    expect(run({ require: { input: 'verified' } })).toThrow('Can\'t require "input".');
    expect(run({ require: { commit: true } })).toThrow('Invalid requirement true for commit. Use unchanged or');
    expect(run({ require: { modelVersion: 'verified' }, experiment: ['requestedModel'] })).toThrow(
      "modelVersion can't be required and part of the experiment",
    );
  });
});

describe('summary', () => {
  it("can't be moved by a case that only one report has", async () => {
    const [shared, worse, extra] = await Promise.all([
      savedCase({ id: 'shared', answers: ['good', 'good'] }),
      savedCase({ id: 'shared', answers: ['good', 'bad'] }),
      savedCase({ id: 'extra', answers: ['good', 'good', 'good', 'good'] }),
    ]);
    const without = pairReports(saved(shared), saved(worse)).summary;
    expect(without.passRateChange).toBe(-0.5);
    const added = pairReports(saved(shared), saved(worse, extra)).summary;
    expect(added).toEqual({ ...without, cases: { ...without.cases, added: 1 } });
    const removed = pairReports(saved(shared, extra), saved(worse)).summary;
    expect(removed).toEqual({ ...without, cases: { ...without.cases, removed: 1 } });
  });

  it('gives each case the same weight, and shows unequal trials', async () => {
    const [a1, a2, b1, b2] = await Promise.all([
      savedCase({ id: 'a', answers: ['good'] }),
      savedCase({ id: 'a', answers: ['good', 'good', 'good', 'bad'] }),
      savedCase({ id: 'b', answers: ['bad'] }),
      savedCase({ id: 'b', answers: ['good'] }),
    ]);
    const { pairs, summary } = pairReports(saved(a1, b1), saved(a2, b2));
    expect(pairs.map((item) => item.equalTrials)).toEqual([false, true]);
    expect(summary).toMatchObject({
      unequalTrials: 1,
      before: { passRate: 0.5, trials: { planned: 2, passed: 1, failed: 1 } },
      // The mean of 3/4 and 1/1, not 4 of 5.
      after: { passRate: 0.875, trials: { planned: 5, passed: 4, failed: 1 } },
      passRateChange: 0.375,
    });
  });

  it('has no rates without a matched case', () => {
    const { summary } = pairReports(saved(), saved());
    expect(summary).toMatchObject({ before: { passRate: null }, after: { passRate: null }, passRateChange: null });
  });

  it.each([
    [2, 1],
    [1, 0],
    [0, 0],
    [-1, 1],
  ])('leaves out a case that says %i of %i planned trials passed', async (passed, planned) => {
    const good = saved(await savedCase());
    const [item] = good.cases;
    // `parseReport` refuses such a file, but the caller can build a report too.
    const bad = { ...good, cases: [{ ...item!, counts: { ...item!.counts, passed, planned } }] };
    for (const result of [pairReports(good, bad), pairReports(bad, good)]) {
      expect(result.pairs[0]).toMatchObject({
        status: 'uncertain',
        reasons: [{ field: 'counts', problem: 'invalid' }],
      });
      expect(result.summary).toMatchObject({ cases: { matched: 0, uncertain: 1 }, passRateChange: null });
    }
  });

  it('leaves the reports alone', async () => {
    const report = saved(await savedCase());
    const copy = structuredClone(report);
    pairReports(report, report, { experiment: ['requestedModel'] });
    expect(report).toEqual(copy);
  });
});

describe('reports from the command line', () => {
  let sandbox: CliSandbox;
  beforeAll(() => {
    sandbox = createCliSandbox('circuit-pairing-');
  }, 60_000);
  afterAll(() => sandbox?.remove());

  /** Runs `code` as a test file, with `VARIANT` in its environment, and reads the JSON report. */
  function reportOf(code: string, variant: string) {
    writeFileSync(
      join(sandbox.dir, 'case.test.js'),
      "import { defineJudge, expect, test } from './dist/index.js';\nconst variant = process.env.VARIANT;\n" + code,
    );
    const run = spawnSync(process.execPath, [sandbox.cli, 'test', 'case.test.js', '--reporter', 'json'], {
      cwd: sandbox.dir,
      encoding: 'utf8',
      env: { ...process.env, VARIANT: variant },
    });
    return { report: parseReport(JSON.parse(run.stdout)), text: run.stdout };
  }

  it('excludes a case that only ran the inputs more or less often, or in another order', { timeout: 60_000 }, () => {
    const code = `
      const inputs = variant.split(' ');
      test('function', { trials: 3, minPassRate: 0 }, async ({ run, trial }) => {
        const { output } = await run((input) => input === 'easy', { input: inputs[trial - 1] });
        expect(output).toBe(true);
      });
      test('sequence', async ({ run }) => {
        for (const input of inputs) await run(() => 'done', { input });
      });`;
    const [before, after, again] = ['easy hard hard', 'easy easy hard', 'easy hard hard'].map((inputs) =>
      reportOf(code, inputs),
    );
    expect([before!, after!].map(({ report }) => report.cases[0]!.counts.passed)).toEqual([1, 2]);
    const { pairs, summary } = pairReports(before!.report, after!.report);
    expect(pairs.map(({ reasons }) => reasons)).toEqual(Array(2).fill([{ field: 'workload', problem: 'changed' }]));
    expect(summary.passRateChange).toBeNull();
    expect(pairReports(before!.report, again!.report).summary.cases.matched).toBe(2);
  });

  it("excludes a verdict that only the judge's task turned around", { timeout: 60_000 }, () => {
    const code = `
      const judge = defineJudge({ name: 'word', instructions: 'Check the word.', evaluator: {
        async evaluate(record, { criterion }, { brief }) {
          const verdict = brief.task === 'say ' + record.output ? 'pass' : 'fail';
          const evidence = [{ eventId: record.events.at(-1).id }];
          return { verdict, criterion, explanation: 'Read it.', evidence, evaluator: { provider: 'local', model: 'm' } };
        },
      } });
      test('color', { evaluator: judge, task: 'say ' + variant }, async ({ run }) => {
        await expect(await run(() => 'blue', { input: 'color' })).toMeetCriterion('Is the requested word');
      });`;
    const [red, blue, again] = ['red', 'blue', 'blue'].map((word) => reportOf(code, word));
    expect([red!, blue!].map(({ report }) => report.cases[0]!.verdict)).toEqual(['fail', 'pass']);
    const { pairs, summary } = pairReports(red!.report, blue!.report);
    expect(pairs).toMatchObject([{ status: 'changed', reasons: [{ field: 'task', problem: 'changed' }] }]);
    expect(summary).toMatchObject({ cases: { matched: 0 }, passRateChange: null });
    expect(pairReports(blue!.report, again!.report).pairs[0]!.status).toBe('matched');
    expect(red!.text).not.toContain('say red');
  });
});
