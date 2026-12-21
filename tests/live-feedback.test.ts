import { describe, expect, test } from 'vitest';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  createEnvironment,
  defineAdapter,
  defineModelCall,
  ExecutionError,
  classify,
  InfrastructureError,
  ollamaEvaluator,
  runAgent,
  runTrials,
  evaluate,
  suiteTest,
} from '../src/index.js';
import { terminal, type RunReport } from '../src/report.js';

const root = resolve(import.meta.dirname, '..');
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as ExecutionError;
  }
  throw Error('Expected the run to fail.');
}

describe('agent errors and the pass rate', () => {
  test('an agent that throws is a failed trial, not an error', async () => {
    const error = await failure(
      runAgent(() => {
        throw Error('schema check failed');
      }, { input: null }),
    );
    expect(error.origin).toBe('agent');
    expect(classify(error)).toBe('fail');
  });

  test('an agent timeout is a failed trial', async () => {
    const error = await failure(runAgent(() => new Promise(() => {}), { input: null, timeout: 10 }));
    expect(error.execution.status).toBe('timed_out');
    expect(classify(error)).toBe('fail');
  });

  test('an InfrastructureError inside the agent stays an error and is retried', async () => {
    const error = await failure(
      runAgent(() => {
        throw new InfrastructureError('provider down');
      }, { input: null }),
    );
    expect(classify(error)).toBe('error');
    let calls = 0;
    const report = await runTrials(
      async () => {
        await runAgent(() => {
          if (calls++ === 0) throw new InfrastructureError('provider down');
          return 'ok';
        }, { input: null });
      },
      { trials: 1, retries: 1 },
    );
    expect(report.verdict).toBe('pass');
    expect(report.trials[0]!.attempts).toHaveLength(2);
  });

  test('provider transport failures are infrastructure errors and are retried', async () => {
    const cases: unknown[] = [
      new TypeError('fetch failed', { cause: Object.assign(Error('connect'), { code: 'ECONNREFUSED' }) }),
      Object.assign(Error('read'), { code: 'ECONNRESET' }),
      Object.assign(Error('Service Unavailable'), { statusCode: 503 }),
      Object.assign(Error('Too Many Requests'), { status: 429 }),
      Error('my wrapper', { cause: new InfrastructureError('provider down') }),
    ];
    for (const thrown of cases) {
      const error = await failure(runAgent(() => Promise.reject(thrown), { input: null }));
      expect(error.origin).toBe('infrastructure');
      expect(classify(error)).toBe('error');
    }
    for (const thrown of [Object.assign(Error('Bad Request'), { status: 400 }), Error('HTTP 503')]) {
      const error = await failure(runAgent(() => Promise.reject(thrown), { input: null }));
      expect(error.origin).toBe('agent');
    }
    let calls = 0;
    const report = await runTrials(
      async () => {
        await runAgent(() => {
          if (calls++ === 0) throw new TypeError('fetch failed');
          return 'ok';
        }, { input: null });
      },
      { trials: 1, retries: 1 },
    );
    expect(report).toMatchObject({ verdict: 'pass' });
    expect(report.trials[0]!.attempts).toHaveLength(2);
  });

  test('a real refused connection is an infrastructure error', async () => {
    const error = await failure(runAgent(() => fetch('http://127.0.0.1:1/'), { input: null }));
    expect(error.origin).toBe('infrastructure');
  });

  test('harness faults and outside cancellation stay errors', async () => {
    const invalid = await failure(runAgent(() => 'ok', { input: null, timeout: -1 }));
    expect(invalid.origin).toBe('harness');
    expect(classify(invalid)).toBe('error');
    const abort = new AbortController();
    const pending = runAgent(() => new Promise(() => {}), { input: null, signal: abort.signal });
    abort.abort(Error('stopped'));
    const cancelled = await failure(pending);
    expect(cancelled.execution.status).toBe('cancelled');
    expect(classify(cancelled)).toBe('error');
  });

  test('minPassRate decides a test where one trial threw', async () => {
    const report = await runTrials(
      async ({ trial }) => {
        await runAgent(() => {
          if (trial === 10) throw Error('empty reply');
          return 'ok';
        }, { input: null });
      },
      { trials: 10, minPassRate: 0.66 },
    );
    expect(report).toMatchObject({ passed: 9, failed: 1, errors: 0, verdict: 'pass' });
  });
});

describe('defineModelCall', () => {
  const format = defineModelCall({
    name: 'format',
    prompt: (input: { bullet: string }) => 'Rewrite: ' + input.bullet,
    call: async (prompt) => ({ text: JSON.stringify({ text: String(prompt).toUpperCase() }), usage: { tokens: 7 } }),
    parse: (text) => {
      const value = JSON.parse(text) as { text: string };
      if (!value.text) throw Error('Empty text');
      return value;
    },
  });

  test('parses a scripted reply in mock mode', async () => {
    const env = createEnvironment();
    env.model.respondWithText(JSON.stringify({ text: 'Led a team' }));
    const record = await runAgent(format, { input: { bullet: 'led team' } }, env);
    expect(record.output).toEqual({ text: 'Led a team' });
    expect(record.metrics).toMatchObject({ modelCalls: 1, toolCalls: null });
    expect(record.events.find((e) => e.type === 'model.requested')).toMatchObject({ input: 'Rewrite: led team' });
  });

  test('uses the live call and its usage in live mode', async () => {
    const record = await runAgent(format, { input: { bullet: 'x' }, mode: 'live' });
    expect(record.output).toEqual({ text: 'REWRITE: X' });
    expect(record.metrics.tokens).toBe(7);
  });

  test('a parse failure is a failed trial', async () => {
    const env = createEnvironment();
    env.model.respondWithText('{"text":""}');
    const error = await failure(runAgent(format, { input: { bullet: 'x' } }, env));
    expect(classify(error)).toBe('fail');
  });
});

test('ollamaEvaluator calls the local OpenAI-compatible endpoint without a key', async () => {
  const record = await runAgent(() => 'Returns are accepted for 30 days.', { input: null });
  let request: { url: string; headers: Record<string, string> } | undefined;
  const judge = ollamaEvaluator({
    model: 'qwen3.5:9b',
    async fetch(url, init) {
      request = { url: String(url), headers: init?.headers as Record<string, string> };
      return Response.json({
        model: 'qwen3.5:9b',
        choices: [
          {
            message: {
              content: JSON.stringify({ verdict: 'pass', ids: [record.events.at(-1)!.id], explanation: 'States 30 days.' }),
            },
          },
        ],
      });
    },
  });
  const finding = await evaluate(record, 'mentions the 30-day window', judge);
  expect(finding.verdict).toBe('pass');
  expect(finding.evaluator.provider).toBe('ollama');
  expect(request!.url).toBe('http://localhost:11434/v1/chat/completions');
  expect(request!.headers).not.toHaveProperty('Authorization');
});

test('ollamaEvaluator keeps its defaults when options are explicitly undefined', async () => {
  const record = await runAgent(() => 'ok', { input: null });
  let url = '';
  const judge = ollamaEvaluator({
    model: 'local',
    baseURL: undefined,
    timeout: undefined,
    async fetch(target) {
      url = String(target);
      return Response.json({
        model: 'local',
        choices: [{ message: { content: JSON.stringify({ verdict: 'inconclusive', ids: [], explanation: 'n/a' }) } }],
      });
    },
  });
  await evaluate(record, 'anything', judge);
  expect(url).toBe('http://localhost:11434/v1/chat/completions');
});

test('the terminal report leaves out metrics the adapter cannot observe', async () => {
  const unit = defineAdapter({
    name: 'unit',
    capabilities: { tools: 'unavailable', models: 'unavailable' },
    execute: () => 'ok',
  });
  const report = await runTrials(
    async ({ records }) => {
      records.push(await runAgent(unit, { input: null }));
    },
    { trials: 1 },
  );
  const run: RunReport = {
    version: 1,
    errors: [],
    exitCode: 0,
    cases: [
      {
        id: 'a',
        name: 'unit',
        location: 'a.ts',
        verdict: 'pass',
        message: '',
        report: {
          ...report,
          testId: 'a',
          fixtureHash: null,
          configHash: 'x',
          cliOverrides: [{ setting: 'trials', test: 1, cli: 10 }],
        },
      },
    ],
  };
  const text = terminal(run, { verbose: true });
  expect(text).toMatch(/Median [\d.]+ ms, P95 [\d.]+ ms$/m);
  expect(text).not.toMatch(/tools \?|steps \?|cost \?|evaluator cost/);
  expect(text).toContain("CLI trials 10 replaced the test's 1");
});

test('fileConcurrency is rejected below project scope', () => {
  expect(() => suiteTest({ fileConcurrency: 1 })('never registered', () => {})).toThrow(/project scope/);
});

test('state is rejected below project scope', () => {
  expect(() => suiteTest({ state: { ignore: ['a.b'] } })('never registered', () => {})).toThrow(/project scope/);
});

describe('CLI', { timeout: 30000 }, () => {
  function cli(cwd: string, ...args: string[]) {
    return spawnSync(
      process.execPath,
      [
        '--no-warnings',
        '--experimental-loader',
        pathToFileURL(join(root, 'tests/replay-loader.mjs')).href,
        join(root, 'src/cli.ts'),
        ...args,
      ],
      { cwd, encoding: 'utf8' },
    );
  }
  test('circuit test --help prints Circuit options', () => {
    const result = cli(root, 'test', '--help');
    expect(result.stdout).toContain('--trials <n>');
    expect(result.stdout).toContain('--file-concurrency <n>');
    expect(result.stdout).toContain('circuit test --help --vitest');
  });
  test('init explains a different Vitest major and edits nothing without a terminal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-init-'));
    try {
      const pkg = JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '^3.2.7' } });
      await writeFile(join(dir, 'package.json'), pkg);
      const result = cli(dir, 'init');
      expect(result.stdout).toContain('Created circuit.config.ts');
      expect(result.stdout).toContain('Vitest 3 would fail to load them');
      expect(result.stdout).toContain('after:  vitest run --exclude "**/*.circuit.test.*"');
      expect(result.stdout).toContain('Run circuit init --yes to apply');
      expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(pkg);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('init --yes adds the exclude, and a second run finds it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-init-'));
    try {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } }));
      expect(cli(dir, 'init', '--yes').stdout).toContain('Updated 1 script.');
      expect(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).scripts.test).toBe('vitest --exclude "**/*.circuit.test.*"');
      const again = cli(dir, 'init');
      expect(again.stdout).toContain('circuit.config.ts already exists');
      expect(again.stdout).toContain('scripts.test already excludes them.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('init only prints the change when the Vitest version is unknown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-init-'));
    try {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' }, devDependencies: { vitest: 'workspace:*' } }));
      const result = cli(dir, 'init', '--yes');
      expect(result.stdout).toContain('because the Vitest version is unknown');
      expect(result.stdout).not.toContain('Updated');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('--env-file loads variables before the config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'circuit-env-'));
    try {
      await writeFile(join(dir, '.env'), 'CIRCUIT_TEST_MODEL=local-model\n');
      await writeFile(
        join(dir, 'circuit.config.ts'),
        "if (process.env.CIRCUIT_TEST_MODEL !== 'local-model') throw Error('env not loaded');\nexport default {};\n",
      );
      const record = await runAgent(() => 'ok', { input: null });
      await writeFile(join(dir, 'a.json'), JSON.stringify(record));
      const result = cli(dir, 'inspect', 'a.json', '--env-file', '.env');
      expect(result.stderr).not.toContain('env not loaded');
      expect(result.status).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
