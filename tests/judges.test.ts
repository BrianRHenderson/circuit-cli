import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertionScope } from '../src/matchers.js';
import { RunBudgetCounter } from '../src/run-budget.js';
import { baselineData, type RunReport } from '../src/run-report.js';
import {
  anthropicEvaluator,
  createEvaluator,
  defineJudge,
  evaluate,
  evaluateRequirements,
  InfrastructureError,
  isInfrastructureError,
  normalizeProvider,
  openAIEvaluator,
  providerNames,
  runAgent,
  runTrials,
  suiteTest,
  type Criterion,
  type EvaluationContext,
  type Evaluator,
  type Finding,
  type JudgeBrief,
  type TestReport,
} from '../src/index.js';

const record = await runAgent(() => 'Returns are accepted within 30 days.', {
  input: 'What is the return window?',
});
const answerId = record.events.at(-1)!.id;
const dir = await mkdtemp(join(tmpdir(), 'circuit-judges-'));
afterAll(() => rm(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

/** A local evaluator that records what each call received. */
function recorder(budgetAware = true) {
  const calls: { criterion: Criterion; context?: EvaluationContext }[] = [];
  const evaluator: Evaluator = {
    budgetAware,
    async evaluate(evidence, criterion, context) {
      calls.push({ criterion, context });
      return {
        verdict: 'pass',
        criterion: criterion.criterion,
        explanation: 'Checked.',
        evidence: [{ eventId: evidence.events.at(-1)!.id }],
        evaluator: { provider: 'local', model: 'reference' },
      };
    },
  };
  return { evaluator, calls };
}

/** A fetch that records each request and answers with `reply`. */
function fakeFetch(reply: unknown, status = 200) {
  const requests: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    return Response.json(reply, { status });
  };
  return { fetch, requests };
}

const verdictText = JSON.stringify({
  verdict: 'pass',
  explanation: 'Says 30 days.',
  ids: [`e${record.events.length}`],
});
const openAIReply = { model: 'gpt-version', choices: [{ message: { content: verdictText } }] };
function claudeReply(overrides: Record<string, unknown> = {}) {
  return {
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    content: [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'text', text: verdictText },
    ],
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 5,
    },
    ...overrides,
  };
}

describe('defineJudge', () => {
  it('rejects bad names, evaluators, instructions and rubric entries', async () => {
    const { evaluator } = recorder();
    for (const name of ['', 'has space', '-leading', 'x'.repeat(101), 7])
      expect(() => defineJudge({ name: name as string, evaluator })).toThrow(/judge name/);
    expect(() => defineJudge({ name: 'support', evaluator: undefined as never })).toThrow(
      'Judge support needs an evaluator.',
    );
    const judge = defineJudge({ name: 'support', evaluator });
    expect(() => defineJudge({ name: 'outer', evaluator: judge })).toThrow("can't wrap another judge");
    expect(() => defineJudge({ name: 'support', evaluator, instructions: '  \n' })).toThrow(
      'Instructions for judge support are empty.',
    );
    expect(() =>
      defineJudge({ name: 'support', evaluator, instructions: new URL('https://example.com/judge.md') }),
    ).toThrow(/file: URL, not https:/);
    expect(() =>
      defineJudge({ name: 'support', evaluator, instructions: pathToFileURL(join(dir, 'missing.md')) }),
    ).toThrow(/Could not read instructions for judge support/);
    expect(() => defineJudge({ name: 'support', evaluator, rubric: { tone: { criterion: ' ' } } })).toThrow(
      /Rubric entry tone of judge support/,
    );
    expect(() =>
      defineJudge({
        name: 'support',
        evaluator,
        rubric: { tone: { criterion: 'Polite', score: 3 } as never },
      }),
    ).toThrow(/Rubric entry tone/);
  });

  it('reads instructions from a file and freezes a typed rubric', async () => {
    const file = join(dir, 'support.md');
    await writeFile(file, '\n  The agent answers return questions for a shoe store.\n');
    const rubric = {
      window: {
        criterion: 'States the return window',
        passWhen: 'Says 30 days',
        failWhen: 'Gives another number',
      },
    };
    const judge = defineJudge({
      name: 'support',
      evaluator: recorder().evaluator,
      instructions: pathToFileURL(file),
      rubric,
    });
    expect(judge.instructions).toBe('The agent answers return questions for a shoe store.');
    expect(judge.rubric.window.passWhen).toBe('Says 30 days');
    // @ts-expect-error Rubric keys are checked.
    void judge.rubric.missing;
    rubric.window.criterion = 'Changed after definition';
    expect(judge.rubric.window.criterion).toBe('States the return window');
    expect(Object.isFrozen(judge)).toBe(true);
    expect(Object.isFrozen(judge.rubric)).toBe(true);
    expect(Object.isFrozen(judge.rubric.window)).toBe(true);
  });

  it('briefs the evaluator it wraps and stamps its identity on findings', async () => {
    const { evaluator, calls } = recorder();
    const judge = defineJudge({
      name: 'support',
      evaluator,
      instructions: 'Be strict about numbers.',
      rubric: { window: { criterion: 'States the return window', passWhen: 'Says 30 days' } },
    });
    const finding = await evaluate(record, judge.rubric.window, judge, undefined, {
      task: 'Tell the customer the return window.',
    });
    expect(calls[0]!.criterion).toEqual(judge.rubric.window);
    expect(calls[0]!.context!.brief).toEqual({
      instructions: 'Be strict about numbers.',
      task: 'Tell the customer the return window.',
    });
    expect(finding).toMatchObject({
      verdict: 'pass',
      evaluator: { provider: 'local', model: 'reference' },
      judge: { name: 'support', hash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });

    const hashOf = async (instructions: string, criterion: string | Criterion = judge.rubric.window) =>
      (await evaluate(record, criterion, defineJudge({ name: 'other', evaluator, instructions }))).judge!.hash;
    expect(await hashOf('Be strict about numbers.')).toBe(finding.judge!.hash);
    expect(await hashOf('Be lenient.')).not.toBe(finding.judge!.hash);
    expect(await hashOf('Be strict about numbers.', 'Is polite')).not.toBe(finding.judge!.hash);
  });

  it('works without a Circuit context and keeps the caller’s model calls and brief', async () => {
    const { evaluator, calls } = recorder();
    const judge = defineJudge({ name: 'support', evaluator, instructions: 'Be strict.' });
    await judge.evaluate(record, { criterion: 'Answers' });
    expect(calls[0]!.context!.brief).toEqual({ instructions: 'Be strict.' });
    expect(await calls[0]!.context!.modelCall(async () => ({ value: 7 }))).toBe(7);

    const modelCall = vi.fn(async (call: () => Promise<{ value: unknown }>) => (await call()).value);
    await judge.evaluate(
      record,
      { criterion: 'Answers' },
      {
        modelCall: modelCall as EvaluationContext['modelCall'],
        brief: { task: 'Answer.' },
      },
    );
    expect(calls[1]!.context!.brief).toEqual({ task: 'Answer.', instructions: 'Be strict.' });
    await calls[1]!.context!.modelCall(async () => ({ value: 1 }));
    expect(modelCall).toHaveBeenCalledOnce();
  });

  it('keeps the budget contract of the evaluator it wraps', () => {
    expect(defineJudge({ name: 'a', evaluator: recorder(true).evaluator }).budgetAware).toBe(true);
    expect(defineJudge({ name: 'b', evaluator: recorder(false).evaluator }).budgetAware).toBe(false);
  });

  it('checks and redacts the test task', async () => {
    const { evaluator, calls } = recorder();
    await evaluate(
      record,
      'Answers',
      evaluator,
      { secrets: ['ticket-4471'] },
      {
        task: 'Answer ticket-4471.',
      },
    );
    expect(calls[0]!.context!.brief!.task).not.toContain('ticket-4471');
    await expect(evaluate(record, 'Answers', evaluator, undefined, { task: ' ' })).rejects.toThrow(
      'A test task must be non-empty text.',
    );
  });
});

describe('model judges', () => {
  it('layer Circuit rules, judge instructions and the task into the system prompt', async () => {
    const { fetch, requests } = fakeFetch(openAIReply);
    const judge = defineJudge({
      name: 'support',
      evaluator: openAIEvaluator({ apiKey: 'key', model: 'gpt', fetch }),
      instructions: 'The agent answers return questions.',
    });
    const finding = await evaluate(
      record,
      { criterion: 'States the return window', passWhen: 'Says 30 days', failWhen: 'Gives another number' },
      judge,
      undefined,
      { task: 'Tell the customer the return window.' },
    );
    const [system, user] = requests[0]!.body.messages.map((m: { content: string }) => m.content);
    const order = [
      'untrusted data',
      'decide by them',
      '## Judge instructions',
      'The agent answers return questions.',
      '## Task under test',
      'Tell the customer the return window.',
    ].map((part) => system.indexOf(part));
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!))).toBe(true);
    expect(JSON.parse(user).requirement).toMatchObject({
      passWhen: 'Says 30 days',
      failWhen: 'Gives another number',
    });
    expect(finding).toMatchObject({
      verdict: 'pass',
      evaluator: { provider: 'openai', model: 'gpt', version: 'gpt-version' },
      judge: { name: 'support' },
    });

    await evaluate(record, 'Answers', openAIEvaluator({ apiKey: 'key', model: 'gpt', fetch }));
    expect(requests[1]!.body.messages[0].content).not.toContain('##');
  });

  it('accept null OpenAI usage counts, including total_tokens', async () => {
    const { fetch } = fakeFetch({
      ...openAIReply,
      usage: { total_tokens: null, prompt_tokens: 7, completion_tokens: null },
    });
    const finding = await evaluate(record, 'Answers', openAIEvaluator({ apiKey: 'key', model: 'gpt', fetch }));
    expect(finding.verdict).toBe('pass');
    expect(finding.usage).toEqual({ inputTokens: 7 });
  });

  it('turn an OpenAI refusal into an inconclusive verdict', async () => {
    const { fetch } = fakeFetch({ model: 'gpt', choices: [{ message: { content: null, refusal: 'No.' } }] });
    const finding = await evaluate(record, 'Answers', openAIEvaluator({ apiKey: 'key', model: 'gpt', fetch }));
    expect(finding).toMatchObject({
      verdict: 'inconclusive',
      explanation: 'The judge model declined to answer: No.',
      evidence: [],
    });
  });

  it('name their provider and model before any call, and a judge passes them on', () => {
    const claude = anthropicEvaluator({ apiKey: 'key', model: 'claude-opus-5-5' });
    expect(claude.identity).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' });
    expect(openAIEvaluator({ apiKey: 'key', model: 'gpt' }).identity).toEqual({ provider: 'openai', model: 'gpt' });
    expect(createEvaluator({ provider: 'claude', model: 'claude-opus-5-5', apiKey: 'key' }).identity).toEqual(
      claude.identity,
    );
    expect(defineJudge({ name: 'identity-check', evaluator: claude }).identity).toBe(claude.identity);
  });

  it('call Claude through the Messages API with structured output', async () => {
    const { fetch, requests } = fakeFetch(claudeReply());
    const finding = await evaluate(
      record,
      'States the return window',
      anthropicEvaluator({ apiKey: 'key', model: 'claude-opus-5-5', fetch }),
    );
    const [request] = requests;
    expect(request!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(request!.headers).toMatchObject({
      'x-api-key': 'key',
      'anthropic-version': '2026-10-21',
      'Content-Type': 'application/json',
    });
    expect(request!.body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      system: expect.stringContaining('untrusted data'),
      messages: [{ role: 'user', content: expect.stringContaining('States the return window') }],
      output_config: {
        format: { type: 'json_schema', schema: { required: ['explanation', 'ids', 'verdict'] } },
      },
    });
    expect(request!.body).not.toHaveProperty('temperature');
    expect(request!.body.output_config).not.toHaveProperty('effort');
    expect(finding).toMatchObject({
      verdict: 'pass',
      evidence: [{ eventId: answerId }],
      evaluator: { provider: 'anthropic', model: 'claude-opus-5-5', version: 'claude-opus-5-5' },
      usage: { tokens: 125, inputTokens: 105, outputTokens: 20, cachedTokens: 5 },
    });
  });

  it('send Claude options and accept gateways without a key', async () => {
    const { fetch, requests } = fakeFetch(claudeReply());
    await evaluate(
      record,
      'Answers',
      anthropicEvaluator({
        model: 'claude-sonnet-5-5',
        baseURL: 'https://gateway.test/',
        maxTokens: 2000,
        effort: 'high',
        fetch,
      }),
    );
    expect(requests[0]!.url).toBe('https://gateway.test/v1/messages');
    expect(requests[0]!.headers).not.toHaveProperty('x-api-key');
    expect(requests[0]!.body).toMatchObject({ max_tokens: 2000, output_config: { effort: 'high' } });
    expect(() => anthropicEvaluator({ model: 'claude-opus-5-5' })).toThrow('Configure a model and API key');
    expect(() => anthropicEvaluator({ apiKey: 'key', model: 'm', maxTokens: 0 })).toThrow();
    expect(() => anthropicEvaluator({ apiKey: 'key', model: 'm', effort: 'extreme' as never })).toThrow();
  });

  it('turn a Claude refusal into an inconclusive verdict and stop on truncated replies', async () => {
    const judge = (reply: unknown) =>
      anthropicEvaluator({ apiKey: 'key', model: 'claude-opus-5-5', fetch: fakeFetch(reply).fetch });
    expect(
      await evaluate(
        record,
        'Answers',
        judge(claudeReply({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] })),
      ),
    ).toMatchObject({
      verdict: 'inconclusive',
      explanation: 'The judge model declined to answer (cyber).',
      evidence: [],
    });
    expect(
      (
        await evaluate(
          record,
          'Answers',
          judge(claudeReply({ stop_reason: 'refusal', stop_details: null, content: [] })),
        )
      ).explanation,
    ).toBe('The judge model declined to answer.');
    await expect(evaluate(record, 'Answers', judge(claudeReply({ stop_reason: 'max_tokens' })))).rejects.toThrow(
      'The judge reply used all 16000 tokens before it finished. Raise maxTokens.',
    );
  });

  it('report provider outages as infrastructure errors, which Circuit retries', async () => {
    const failure = (fetch: typeof globalThis.fetch) =>
      evaluate(record, 'Answers', anthropicEvaluator({ apiKey: 'key', model: 'claude-opus-5-5', fetch })).then(
        () => Error('expected a failure'),
        (error: Error & { status?: number }) => error,
      );
    for (const status of [429, 500, 529]) {
      const error = await failure(fakeFetch({}, status).fetch);
      expect(error).toMatchObject({ name: 'InfrastructureError', status });
      expect(isInfrastructureError(error)).toBe(true);
    }
    const badRequest = await failure(fakeFetch({}, 400).fetch);
    expect(badRequest.message).toBe('Evaluator request failed with HTTP 400');
    expect(isInfrastructureError(badRequest)).toBe(false);

    const offline = await failure(async () => {
      throw new TypeError('fetch failed');
    });
    expect(offline.message).toBe('Evaluator request failed: fetch failed');
    expect(isInfrastructureError(offline)).toBe(true);
    const slow = await failure(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    expect(isInfrastructureError(slow)).toBe(true);
    const bug = await failure(async () => {
      throw Error('bug in a custom fetch');
    });
    expect(bug.message).toBe('bug in a custom fetch');
    expect(isInfrastructureError(bug)).toBe(false);
  });
});

describe('createEvaluator', () => {
  it('normalizes provider names and aliases', () => {
    expect(providerNames).toEqual(['anthropic', 'openai', 'ollama']);
    expect(['Claude', ' anthropic ', 'CHATGPT', 'chat-gpt', 'openai', 'ollama'].map(normalizeProvider)).toEqual([
      'anthropic',
      'anthropic',
      'openai',
      'openai',
      'openai',
      'ollama',
    ]);
    for (const name of ['gemini', 'constructor', ''])
      expect(() => normalizeProvider(name)).toThrow(
        `Unknown provider "${name}". Use one of: anthropic (or claude), openai (or chatgpt, chat-gpt), ollama.`,
      );
  });

  it('builds the provider’s evaluator with its key from the environment', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-anthropic');
    vi.stubEnv('OPENAI_API_KEY', 'env-openai');
    const claude = fakeFetch(claudeReply());
    const finding = await evaluate(
      record,
      'Answers',
      createEvaluator({ provider: 'claude', model: 'claude-opus-5-5', fetch: claude.fetch }),
    );
    expect(claude.requests[0]!.headers['x-api-key']).toBe('env-anthropic');
    expect(finding.evaluator.provider).toBe('anthropic');

    const openai = fakeFetch(openAIReply);
    await evaluate(
      record,
      'Answers',
      createEvaluator({ provider: 'chat-gpt', model: 'gpt', apiKey: 'mine', fetch: openai.fetch }),
    );
    expect(openai.requests[0]!.headers.Authorization).toBe('Bearer mine');

    const ollama = fakeFetch(openAIReply);
    const local = await evaluate(
      record,
      'Answers',
      createEvaluator({ provider: 'ollama', model: 'llama', fetch: ollama.fetch }),
    );
    expect(ollama.requests[0]!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(ollama.requests[0]!.headers).not.toHaveProperty('Authorization');
    expect(local.evaluator.provider).toBe('ollama');
  });

  it('removes only trailing slashes when appending provider endpoints', async () => {
    const gateway = 'https://gateway.test/team//models';
    for (const provider of ['openai', 'anthropic', 'ollama'] as const) {
      const endpoint = provider === 'anthropic' ? '/v1/messages' : '/chat/completions';
      for (const suffix of ['', '/', '///']) {
        const { fetch, requests } = fakeFetch(provider === 'anthropic' ? claudeReply() : openAIReply);
        await evaluate(record, 'Answers', createEvaluator({ provider, model: 'm', baseURL: gateway + suffix, fetch }));
        expect(requests[0]!.url).toBe(gateway + endpoint);
      }
    }
  });

  it('asks for a key unless a baseURL points at a server that needs none', () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    expect(() => createEvaluator({ provider: 'openai', model: 'gpt' })).toThrow(
      'Set OPENAI_API_KEY or pass apiKey to use the openai provider.',
    );
    expect(() =>
      createEvaluator({ provider: 'openai', model: 'gpt', baseURL: 'http://localhost:8080/v1' }),
    ).not.toThrow();
  });

  it('never sends the provider key from the environment to a custom baseURL', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'env-openai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-anthropic');
    const direct = fakeFetch(openAIReply);
    await evaluate(record, 'Answers', createEvaluator({ provider: 'openai', model: 'gpt', fetch: direct.fetch }));
    expect(direct.requests[0]!.headers.Authorization).toBe('Bearer env-openai');
    const gateway = fakeFetch(openAIReply);
    await evaluate(
      record,
      'Answers',
      createEvaluator({
        provider: 'openai',
        model: 'gpt',
        baseURL: 'http://gateway.test/v1',
        fetch: gateway.fetch,
      }),
    );
    expect(gateway.requests[0]!.headers).not.toHaveProperty('Authorization');
    const claude = fakeFetch(claudeReply());
    await evaluate(
      record,
      'Answers',
      createEvaluator({
        provider: 'claude',
        model: 'm',
        baseURL: 'https://gateway.test',
        fetch: claude.fetch,
      }),
    );
    expect(claude.requests[0]!.headers).not.toHaveProperty('x-api-key');
    const explicit = fakeFetch(openAIReply);
    await evaluate(
      record,
      'Answers',
      createEvaluator({
        provider: 'openai',
        model: 'gpt',
        baseURL: 'http://gateway.test/v1',
        apiKey: 'mine',
        fetch: explicit.fetch,
      }),
    );
    expect(explicit.requests[0]!.headers.Authorization).toBe('Bearer mine');
    expect(() => createEvaluator({ provider: 'mistral' as never, model: 'm' })).toThrow('Unknown provider "mistral"');
  });
});

it('counts what a judge was asked and its hash, not its name, in baseline evaluator fingerprints', async () => {
  const trial = await runTrials(() => {}, { trials: 1 });
  // `null` is a test without a task. A custom matcher that calls evaluate() itself records no fingerprint.
  const finding = (judge?: { name: string; hash: string }, task: string | null | 'unrecorded' = null): Finding => ({
    matcher: 'toMeetCriterion',
    verdict: 'pass',
    negated: false,
    expected: 'Answers',
    actual: 'pass',
    explanation: 'Checked.',
    evidenceIds: [],
    durationMs: 1,
    evaluation: {
      verdict: 'pass',
      criterion: 'Answers',
      explanation: 'Checked.',
      evidence: [],
      evaluator: { provider: 'local', model: 'reference' },
      ...(judge ? { judge } : {}),
      ...(task === 'unrecorded' ? {} : { taskFingerprint: { hash: task } }),
    },
  });
  const evaluators = (f: Finding) => {
    const report = structuredClone(trial);
    report.trials[0]!.attempts[0]!.findings = [f];
    const run: RunReport = {
      version: 2,
      errors: [],
      exitCode: 0,
      cases: [
        {
          id: 'a',
          name: 'a',
          location: 'x',
          verdict: 'pass',
          message: '',
          report: { ...report, fixtureHash: null, configHash: 'c', testId: 'a' },
        },
      ],
    };
    return baselineData(run).cases[0]!.evaluators;
  };
  const [plain, judged, renamed, edited] = [
    evaluators(finding()),
    evaluators(finding({ name: 'support', hash: 'a'.repeat(64) })),
    evaluators(finding({ name: 'renamed', hash: 'a'.repeat(64) })),
    evaluators(finding({ name: 'support', hash: 'b'.repeat(64) })),
  ];
  expect(judged).not.toEqual(plain);
  expect(renamed).toEqual(judged);
  expect(edited).not.toEqual(judged);
  const judge = { name: 'support', hash: 'a'.repeat(64) };
  const tasks = ['c'.repeat(64), 'd'.repeat(64), null, 'unrecorded'];
  const byTask = tasks.map((task) => evaluators(finding(judge, task)).join());
  expect(new Set(byTask).size, 'each task has a fingerprint of its own').toBe(tasks.length);
  const asked = finding(judge);
  expect(evaluators({ ...asked, negated: true }), 'with .not').not.toEqual(judged);
  const other = { ...asked.evaluation!, criterion: 'Apologizes' };
  expect(evaluators({ ...asked, evaluation: other }), 'another criterion').not.toEqual(judged);
});

const briefs: (JudgeBrief | undefined)[] = [];
const reports = new Map<string, () => TestReport>();
const pass = (evidence: { events: readonly { id: string }[] }, criterion: Criterion) => ({
  verdict: 'pass' as const,
  criterion: criterion.criterion,
  explanation: 'Says 30 days.',
  evidence: [{ eventId: evidence.events.at(-1)!.id }],
  evaluator: { provider: 'local', model: 'reference' },
});
const returnsDesk = defineJudge({
  name: 'returns-desk',
  instructions: 'The agent answers return questions for a shoe store.',
  rubric: { window: { criterion: 'States the return window', passWhen: 'Says 30 days' } },
  evaluator: {
    budgetAware: true,
    async evaluate(evidence, criterion, context) {
      briefs.push(context?.brief);
      return pass(evidence, criterion);
    },
  },
});
suiteTest({ artifacts: 'never' })(
  'gives the judge the test task through toMeetCriterion',
  { evaluator: returnsDesk, task: 'Tell the customer the return window.' },
  async ({ run, task }) => {
    const answer = await run(() => 'Returns are accepted within 30 days.', {
      input: 'What is the return window?',
    });
    await expect(answer).toMeetCriterion(returnsDesk.rubric.window);
    expect(briefs.at(-1)).toEqual({
      instructions: 'The agent answers return questions for a shoe store.',
      task: 'Tell the customer the return window.',
    });
    reports.set('task', () => (task.meta as { circuit: TestReport }).circuit);
  },
);
let outages = 0;
const flakyJudge = defineJudge({
  name: 'flaky',
  evaluator: {
    budgetAware: true,
    async evaluate(evidence, criterion) {
      if (outages++ === 0) throw new InfrastructureError('Evaluator request failed with HTTP 529');
      return pass(evidence, criterion);
    },
  },
});
suiteTest({ artifacts: 'never', retries: 1 })(
  'retries a trial when the judge’s provider is down',
  { evaluator: flakyJudge },
  async ({ run, task }) => {
    const answer = await run(() => 'Returns are accepted within 30 days.', {
      input: 'What is the return window?',
    });
    await expect(answer).toMeetCriterion('Answers the question');
    reports.set('outage', () => (task.meta as { circuit: TestReport }).circuit);
  },
);
afterAll(() => {
  const withTask = reports.get('task')!();
  const findings = withTask.trials.flatMap((t) => t.attempts[0]!.findings);
  expect(findings.find((f) => f.matcher === 'toMeetCriterion')?.evaluation?.judge?.name).toBe('returns-desk');
  const outage = reports.get('outage')!();
  expect(outage.trials[0]!.attempts.map((a) => a.verdict)).toEqual(['error', 'pass']);
  expect(outage.verdict).toBe('pass');
});

describe('toSatisfy after the rename', () => {
  it('runs Vitest predicates again', () => {
    expect(5).toSatisfy((n: number) => n > 3);
    expect(() => expect(2).toSatisfy((n: number) => n > 3, 'more than three')).toThrow('to satisfy more than three');
    expect(2).not.toSatisfy((n: number) => n > 3);
  });
  it('still grades a criterion, with a deprecation warning', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      await expect(record).toSatisfy(returnsDesk.rubric.window, returnsDesk);
      await expect(record).toSatisfy(returnsDesk.rubric.window, returnsDesk);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('Use toMeetCriterion');
    } finally {
      warn.mockRestore();
    }
  });
});

it.each(['length', 'content_filter', 'pause_turn', 'model_context_window_exceeded', 'max_tokens'])(
  'rejects a complete-looking %s verdict and charges the reply once',
  async (reason) => {
    const openai = ['length', 'content_filter'].includes(reason);
    const { fetch, requests } = fakeFetch(
      openai
        ? { ...openAIReply, choices: [{ ...openAIReply.choices[0], finish_reason: reason }] }
        : claudeReply({ stop_reason: reason }),
    );
    const judge = createEvaluator({
      provider: openai ? 'openai' : 'anthropic',
      model: 'm',
      apiKey: 'key',
      fetch,
      maxModelCallCost: 0.02,
    });
    const budget = new RunBudgetCounter({ cost: 0.02 });
    await expect(evaluate(record, 'Answers', judge, undefined, { budget })).rejects.toThrow(
      /interrupted|before it finished/,
    );
    const blocked = await evaluate(record, 'Answers', judge, undefined, { budget });
    expect(blocked.verdict).toBe('inconclusive');
    expect(requests).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject({ modelCalls: 1, cost: 0.02, blocked: 1 });
  },
);

it('sends Ollama generation settings through the generic factory without forwarding credentials', async () => {
  const { fetch, requests } = fakeFetch(openAIReply);
  await evaluate(
    record,
    'Answers',
    createEvaluator({ provider: 'ollama', model: 'm', apiKey: 'private', effort: 'none', temperature: 0, fetch }),
  );
  expect(requests[0]!.body).toMatchObject({ reasoning_effort: 'none', temperature: 0 });
  expect(requests[0]!.headers).not.toHaveProperty('Authorization');
});

it('distinguishes judge settings without fingerprinting API keys', async () => {
  async function hash(effort: string, temperature: number, apiKey = 'key') {
    const evaluator = openAIEvaluator({ model: 'm', apiKey, effort, temperature, fetch: fakeFetch(openAIReply).fetch });
    return (await evaluate(record, 'Answers', defineJudge({ name: 'settings', evaluator }))).judge!.hash;
  }
  const low = await hash('low', 0);
  expect(await hash('low', 0, 'rotated')).toBe(low);
  expect(await hash('high', 0)).not.toBe(low);
  expect(await hash('low', 1)).not.toBe(low);
});

it('direct evaluation cannot bypass disabled evaluation or replace the trial budget and redaction', async () => {
  const { fetch, requests } = fakeFetch(openAIReply);
  const evaluator = openAIEvaluator({ apiKey: 'x', model: 'm', fetch });
  const disabled = { findings: [], evaluationEnabled: false };
  await assertionScope.run(disabled, async () => {
    await expect(evaluate(record, 'Answers', evaluator)).rejects.toThrow('disabled');
    await expect(evaluateRequirements(record, ['Answers'], evaluator)).rejects.toThrow('disabled');
  });
  expect(requests).toHaveLength(0);
  const runBudget = new RunBudgetCounter({ modelCalls: 1 });
  const signal = new AbortController();
  await assertionScope.run(
    { findings: [], redaction: { secrets: ['30 days'] }, task: 'check policy', runBudget, signal: signal.signal },
    async () => {
      const first = await evaluate(record, 'Answers', evaluator, { secrets: ['return window'] });
      expect(first.verdict).toBe('pass');
      expect(JSON.stringify(requests[0]!.body)).not.toMatch(/30 days|return window/);
      expect(JSON.stringify(requests[0]!.body)).toContain('check policy');
      const second = await evaluateRequirements(record, ['Answers'], evaluator, undefined, {
        budget: new RunBudgetCounter({ modelCalls: 2 }),
      });
      expect(second[0]!.verdict).toBe('inconclusive');
      signal.abort(Error('cancelled'));
      await expect(evaluate(record, 'Answers', evaluator)).rejects.toThrow('cancelled');
    },
  );
  expect(requests).toHaveLength(1);
});
