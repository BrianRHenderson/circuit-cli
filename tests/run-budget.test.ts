import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { costUnits, RunBudgetLedger } from '../src/run-budget.js';

// The CLI tests build into the repo's dist/ and run the fixture configs from the repo root, wherever Vitest starts.
const repo = fileURLToPath(new URL('..', import.meta.url));

describe('run budget ledger', () => {
  it('rounds decimal amounts at the billionth without floating-point scaling', () => {
    expect(costUnits(1e-10, 'down')).toBe(0n);
    expect(costUnits(1e-10, 'up')).toBe(1n);
    expect(costUnits(0.000000001, 'up')).toBe(1n);
    expect(costUnits(0.1000000001, 'down')).toBe(100000000n);
    expect(costUnits(0.1000000001, 'up')).toBe(100000001n);
    expect(costUnits(3 * 0.1, 'nearest')).toBe(300000000n);
    expect(costUnits(4e-10, 'nearest')).toBe(0n);
    expect(costUnits(5e-10, 'nearest')).toBe(1n);
  });
  it('serializes shared and category limits and retains uncertain reservations', () => {
    const ledger = new RunBudgetLedger({
      modelCalls: 2,
      cost: 1,
      agent: { modelCalls: 1 },
    });
    ledger.reserve('a', 'agent', 0.4);
    ledger.dispatch('a');
    expect(() => ledger.reserve('b', 'agent', 0.1)).toThrow();
    ledger.reserve('c', 'evaluator', 0.6);
    ledger.dispatch('c');
    expect(() => ledger.reserve('d', 'evaluator', 0)).toThrow();
    ledger.settle('a', 0.1);
    ledger.settle('a', 0.4);
    ledger.settle('c');
    expect(ledger.snapshot().overall).toMatchObject({
      calls: 2,
      spentUnits: '100000000',
      pendingUnits: '600000000',
      missingCosts: 1,
    });
    expect(JSON.parse(JSON.stringify(ledger.snapshot()))).toEqual(ledger.snapshot());
  });
  it('requires hard guarantees, releases cancelled reservations, and halts on violation', () => {
    const ledger = new RunBudgetLedger({ cost: 1, modelCalls: 1 });
    expect(() => ledger.reserve('unknown', 'agent')).toThrow(/guaranteed/);
    ledger.reserve('cancelled', 'agent', 0.1);
    ledger.cancel('cancelled');
    ledger.reserve('actual', 'agent', 0.1);
    ledger.dispatch('actual');
    expect(() => ledger.settle('actual', 0.2)).toThrow(/guarantee violated/);
    expect(() => ledger.reserve('later', 'agent', 0)).toThrow(/guarantee violated/);
  });
  it('permits soft overrun and reports missing charges', () => {
    const ledger = new RunBudgetLedger({
      cost: 1,
      modelCalls: 3,
      enforcement: 'soft',
    });
    ledger.reserve('a', 'agent');
    ledger.dispatch('a');
    ledger.reserve('b', 'evaluator');
    ledger.dispatch('b');
    ledger.settle('a', 1.1);
    ledger.settle('b');
    expect(ledger.snapshot().overall).toMatchObject({
      spentUnits: '1100000000',
      overrunUnits: '100000000',
      missingCosts: 1,
    });
    expect(() => ledger.reserve('c', 'agent')).toThrow(/Cost budget/);
  });
});

it('serializes racing clients and rejects stale generations', async () => {
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const coordinator = await startBudgetCoordinator({ modelCalls: 1 });
  try {
    const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
    const outcomes = await Promise.allSettled(
      ['a', 'b'].map((id) =>
        budgetRequest(coordinator.endpoint, {
          action: 'reserve',
          generation,
          id,
          category: 'agent',
        }),
      ),
    );
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(coordinator.snapshot().overall.calls).toBe(1);
    coordinator.reset();
    await expect(
      budgetRequest(coordinator.endpoint, {
        action: 'dispatch',
        generation,
        id: 'a',
      }),
    ).rejects.toThrow(/Stale/);
    expect(coordinator.snapshot().overall.calls).toBe(0);
  } finally {
    await coordinator.close();
  }
});

it('does not require a cost guarantee for a call-only budget', () => {
  const ledger = new RunBudgetLedger({ modelCalls: 2 });
  ledger.reserve('a', 'agent');
  ledger.dispatch('a');
  ledger.settle('a', 0.25);
  expect(ledger.snapshot().halted).toBeNull();
  ledger.reserve('b', 'evaluator');
});

it('enforces one call across separate test files and reports the blocked operation', async () => {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const execute = (args: string[], env = process.env) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise, reject) => {
      execFile(
        process.execPath,
        args,
        { cwd: repo, env, timeout: 20000, maxBuffer: 2_000_000 },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== 'number') return reject(error);
          resolvePromise({
            code: typeof error?.code === 'number' ? error.code : 0,
            stdout,
            stderr,
          });
        },
      );
    });
  const build = await execute([resolve(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json']);
  expect(build.code, build.stderr + build.stdout).toBe(0);
  const directory = await mkdtemp(join(tmpdir(), 'circuit-budget-test-'));
  const output = join(directory, 'calls.txt');
  const run = await execute(
    [resolve(repo, 'dist/cli.js'), 'test', '--circuit-config', 'tests/run-budget-fixtures/config.ts'],
    { ...process.env, BUDGET_RACE_FILE: output },
  );
  expect(run.code).toBe(2);
  const report = JSON.parse(run.stdout);
  expect(report.cases.map((c: { verdict: string }) => c.verdict).sort()).toEqual(['error', 'pass']);
  expect(report.runBudget.overall.calls).toBe(1);
  expect(report.runBudget.blocked).toHaveLength(1);
  expect((await readFile(output, 'utf8')).trim().split('\n')).toEqual(['call']);
}, 30000);

it('marks a multi-call evaluator inconclusive when its second dispatch is blocked', async () => {
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const { evaluate } = await import('../src/evaluation.js');
  const { runAgent } = await import('../src/core.js');
  const coordinator = await startBudgetCoordinator({ modelCalls: 1 });
  try {
    const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
    const record = await runAgent(() => 'done', { input: null });
    let calls = 0;
    const finding = await evaluate(
      record,
      'quality',
      {
        budgetAware: true,
        async evaluate(_record, criterion, context) {
          await context!.modelCall(async () => {
            calls++;
            return { value: 'first', cost: 0 };
          });
          try {
            await context!.modelCall(async () => {
              calls++;
              return { value: 'second', cost: 0 };
            });
          } catch {
            /* Evaluators cannot hide a blocked request. */
          }
          return {
            verdict: 'pass',
            criterion: criterion.criterion,
            explanation: 'ok',
            evidence: [],
            evaluator: { provider: 'test', model: 'test' },
          };
        },
      },
      undefined,
      { endpoint: coordinator.endpoint, generation },
    );
    expect(finding.verdict).toBe('inconclusive');
    expect(calls).toBe(1);
    expect(coordinator.snapshot().evaluator.calls).toBe(1);
  } finally {
    await coordinator.close();
  }
});

it('halts previously admitted dispatches after a hard guarantee violation', () => {
  const ledger = new RunBudgetLedger({ cost: 2 });
  ledger.reserve('a', 'agent', 1);
  ledger.reserve('b', 'evaluator', 1);
  ledger.dispatch('a');
  expect(() => ledger.settle('a', 1.1)).toThrow(/guarantee/);
  expect(() => ledger.dispatch('b')).toThrow(/guarantee/);
  expect(ledger.snapshot().blocked).toContainEqual({ id: 'b', reason: 'Hard cost guarantee violated' });
});

it('counts a failed dispatch before a retry and retains an unknown hard cost', async () => {
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const { createEnvironment, runAgent } = await import('../src/core.js');
  const coordinator = await startBudgetCoordinator({ modelCalls: 1, cost: 1 });
  try {
    const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
    let calls = 0;
    const env = {
      ...createEnvironment(),
      runBudget: { endpoint: coordinator.endpoint, generation },
    };
    await expect(
      runAgent(
        {
          name: 'retry',
          maxModelCallCost: 0.5,
          capabilities: {
            tools: 'unavailable',
            models: 'complete',
            live: true,
          },
          async execute(_input, ctx) {
            const provider = async () => {
              calls++;
              throw Error('provider failed');
            };
            try {
              await ctx.callModel(null, provider);
            } catch {}
            await ctx.callModel(null, provider);
          },
        },
        { input: null, mode: 'live' },
        env,
      ),
    ).rejects.toThrow(/budget exhausted/i);
    expect(calls).toBe(1);
    expect(coordinator.snapshot().overall).toMatchObject({
      calls: 1,
      pendingUnits: '500000000',
      missingCosts: 1,
    });
  } finally {
    await coordinator.close();
  }
});

it('resets the coordinator for a watch rerun', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, readFile, utimes } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'circuit-budget-watch-'));
  const output = join(directory, 'calls.txt');
  const child = spawn(
    process.execPath,
    [resolve(repo, 'dist/cli.js'), 'test', '--watch', '--circuit-config', 'tests/run-budget-fixtures/config.ts'],
    {
      cwd: repo,
      env: { ...process.env, BUDGET_RACE_FILE: output },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stdout = '',
    stderr = '',
    rerunRequested = false,
    stopped = false;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (part: string) => {
    stderr += part;
  });
  child.stdout.on('data', (part: string) => {
    stdout += part;
    const reports = (stdout.match(/"runBudget":/g) ?? []).length;
    if (reports >= 1 && !rerunRequested) {
      rerunRequested = true;
      void utimes(resolve(repo, 'tests/run-budget-fixtures/a.budget.ts'), new Date(), new Date());
    }
    if (reports >= 2 && !stopped) {
      stopped = true;
      child.stdin.write('q\n');
    }
  });
  const code = await new Promise<number | null>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(Error('Watch rerun timed out: ' + stderr));
    }, 20000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolvePromise(code);
    });
  });
  expect(code).toBe(0);
  expect((stdout.match(/"runBudget":/g) ?? []).length).toBeGreaterThanOrEqual(2);
  expect((await readFile(output, 'utf8')).trim().split('\n')).toEqual(['call', 'call']);
}, 30000);

it('does not reserve shared capacity for categories and isolates category exhaustion', () => {
  const ledger = new RunBudgetLedger({
    modelCalls: 3,
    agent: { modelCalls: 1 },
    evaluator: { modelCalls: 3 },
  });
  ledger.reserve('a', 'agent');
  ledger.dispatch('a');
  ledger.settle('a', 0);
  expect(() => ledger.reserve('b', 'agent')).toThrow(/Model call budget/);
  ledger.reserve('c', 'evaluator');
  ledger.dispatch('c');
  ledger.settle('c', 0);
  ledger.reserve('d', 'evaluator');
  ledger.dispatch('d');
  ledger.settle('d', 0);
  expect(ledger.snapshot().overall.calls).toBe(3);
  expect(() => ledger.reserve('e', 'evaluator')).toThrow(/Model call budget/);
});

it('retains a hard reservation when a dispatched worker dies', async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const coordinator = await startBudgetCoordinator({ cost: 1 });
  try {
    const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
    const moduleUrl = pathToFileURL(resolve(repo, 'dist/run-budget-ipc.js')).href;
    const program = `import { budgetRequest, startBudgetSession } from ${JSON.stringify(moduleUrl)};
      const endpoint = JSON.parse(process.env.BUDGET_ENDPOINT);
      await startBudgetSession(endpoint);
      await budgetRequest(endpoint, { action: 'reserve', generation: process.env.BUDGET_GENERATION, id: 'lost', category: 'agent', maximum: 0.6 });
      await budgetRequest(endpoint, { action: 'dispatch', generation: process.env.BUDGET_GENERATION, id: 'lost' });
      process.stdout.write('ready\\n'); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
      env: {
        ...process.env,
        BUDGET_ENDPOINT: JSON.stringify(coordinator.endpoint),
        BUDGET_GENERATION: generation,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(Error('Worker did not dispatch')), 5000);
      child.stdout.once('data', () => {
        clearTimeout(timer);
        resolvePromise();
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    child.kill();
    await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));
    for (let i = 0; i < 100 && !coordinator.snapshot().halted; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(coordinator.snapshot().halted).toMatch(/session lost/);
    await expect(
      budgetRequest(coordinator.endpoint, {
        action: 'reserve',
        generation,
        id: 'replacement',
        category: 'evaluator',
        maximum: 0.5,
      }),
    ).rejects.toThrow(/session lost/);
    expect(coordinator.snapshot().overall.pendingUnits).toBe('600000000');
  } finally {
    await coordinator.close();
  }
}, 10000);

it.each(['reserve', 'dispatch'] as const)('halts after a lost %s acknowledgement', async (action) => {
  const { createServer, createConnection } = await import('node:net');
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const coordinator = await startBudgetCoordinator({ cost: 1 });
  const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
  if (action === 'dispatch')
    await budgetRequest(coordinator.endpoint, {
      action: 'reserve',
      generation,
      id: 'uncertain',
      category: 'agent',
      maximum: 0.5,
    });
  let connections = 0;
  const proxy = createServer((client) => {
    const upstream = createConnection({ host: '127.0.0.1', port: coordinator.endpoint.port });
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.pipe(upstream);
    if (++connections === 1)
      upstream.once('data', () => {
        client.destroy();
        upstream.destroy();
      });
    else upstream.pipe(client);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const address = proxy.address();
    if (!address || typeof address === 'string') throw Error('Proxy unavailable');
    const endpoint = { port: address.port, token: coordinator.endpoint.token };
    const command =
      action === 'reserve'
        ? { action, generation, id: 'uncertain', category: 'agent' as const, maximum: 0.5 }
        : { action, generation, id: 'uncertain' };
    await expect(budgetRequest(endpoint, command)).rejects.toThrow(/connection closed/);
    expect(coordinator.snapshot().halted).toMatch(/connection lost/);
    expect(coordinator.snapshot().overall.pendingUnits).toBe('500000000');
    await expect(
      budgetRequest(coordinator.endpoint, {
        action: 'reserve',
        generation,
        id: 'later',
        category: 'agent',
        maximum: 0,
      }),
    ).rejects.toThrow(/connection lost/);
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await coordinator.close();
  }
});

it('makes a swallowed agent session loss fatal before provider invocation', async () => {
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const { createEnvironment, runAgent, ExecutionError } = await import('../src/core.js');
  const { classify, runTrials } = await import('../src/trials.js');
  const coordinator = await startBudgetCoordinator({ modelCalls: 1 });
  try {
    const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
    let calls = 0;
    const session = {
      generation,
      assertActive() {
        throw Error('session lost');
      },
      async close() {},
    };
    const env = () => ({
      ...createEnvironment(),
      runBudget: { endpoint: coordinator.endpoint, generation, session },
    });
    const catching = () =>
      runAgent(
        {
          name: 'catching',
          capabilities: { tools: 'unavailable', models: 'complete', live: true },
          async execute(_input, context) {
            try {
              await context.callModel(null, async () => {
                calls++;
                return { result: { type: 'text', text: 'x' } };
              });
            } catch {}
            return 'done';
          },
        },
        { input: null, mode: 'live' },
        env(),
      );
    const error = await catching().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExecutionError);
    expect((error as InstanceType<typeof ExecutionError>).message).toMatch(/session lost/);
    expect(calls).toBe(0);
    // The provider was never invoked, so the failed request is marked as not dispatched.
    expect((error as { execution: { events: unknown[] } }).execution.events).toContainEqual(
      expect.objectContaining({ type: 'model.failed', dispatched: false }),
    );
    // A lost budget session is the harness's fault: it stays an error whatever the pass rate.
    expect((error as InstanceType<typeof ExecutionError>).origin).toBe('harness');
    expect(classify(error)).toBe('error');
    const report = await runTrials(async () => void (await catching()), { trials: 2, minPassRate: 0 });
    expect(report).toMatchObject({ errors: 2, failed: 0, verdict: 'error' });
  } finally {
    await coordinator.close();
  }
});

it('does not let evaluators hide a hard guarantee violation during settlement', async () => {
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const { evaluate } = await import('../src/evaluation.js');
  const { runAgent } = await import('../src/core.js');
  const coordinator = await startBudgetCoordinator({ cost: 1 });
  try {
    const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
    const record = await runAgent(() => 'done', { input: null });
    await expect(
      evaluate(
        record,
        'quality',
        {
          budgetAware: true,
          async evaluate(r, criterion, context) {
            try {
              await context!.modelCall(async () => ({ value: 'x', cost: 0.2 }), 0.1);
            } catch {}
            return {
              verdict: 'pass',
              criterion: criterion.criterion,
              explanation: 'ok',
              evidence: [{ eventId: r.events[0]!.id }],
              evaluator: { provider: 'test', model: 'test' },
            };
          },
        },
        undefined,
        { budget: { endpoint: coordinator.endpoint, generation } },
      ),
    ).rejects.toThrow(/guarantee violated/);
  } finally {
    await coordinator.close();
  }
});

it('accepts a fragmented graceful session close frame', async () => {
  const { createConnection } = await import('node:net');
  const { startBudgetCoordinator } = await import('../src/run-budget-ipc.js');
  const coordinator = await startBudgetCoordinator({ modelCalls: 1 });
  const socket = createConnection({ host: '127.0.0.1', port: coordinator.endpoint.port });
  socket.setEncoding('utf8');
  socket.setNoDelay(true);
  try {
    const receive = () =>
      new Promise<string>((resolve, reject) => {
        socket.once('data', resolve);
        socket.once('error', reject);
      });
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write(JSON.stringify({ action: 'watch', token: coordinator.endpoint.token }) + '\n');
    expect(JSON.parse(await receive()).ok).toBe(true);
    const ack = receive();
    const closed = new Promise<void>((resolve) => socket.once('close', resolve));
    for (const char of JSON.stringify({ action: 'close' }) + '\n') {
      socket.write(char);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(JSON.parse(await ack).ok).toBe(true);
    await closed;
    expect(coordinator.snapshot().halted).toBeNull();
  } finally {
    socket.destroy();
    await coordinator.close();
  }
});

it('marks an evaluation inconclusive when a halted dispatch error is caught', async () => {
  const { createServer, createConnection } = await import('node:net');
  const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
  const { evaluate } = await import('../src/evaluation.js');
  const { runAgent } = await import('../src/core.js');
  const coordinator = await startBudgetCoordinator({ modelCalls: 1 });
  const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
  let connections = 0,
    calls = 0;
  const proxy = createServer((client) => {
    const upstream = createConnection({ host: '127.0.0.1', port: coordinator.endpoint.port });
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.pipe(upstream);
    if (++connections === 1)
      upstream.once('data', (data) => {
        void budgetRequest(coordinator.endpoint, { action: 'halt', generation }).then(() => client.end(data));
      });
    else upstream.pipe(client);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const address = proxy.address();
    if (!address || typeof address === 'string') throw Error('Proxy unavailable');
    const record = await runAgent(() => 'done', { input: null });
    const finding = await evaluate(
      record,
      'quality',
      {
        budgetAware: true,
        async evaluate(r, criterion, context) {
          try {
            await context!.modelCall(async () => {
              calls++;
              return { value: 'x' };
            });
          } catch {}
          return {
            verdict: 'pass',
            criterion: criterion.criterion,
            explanation: 'ok',
            evidence: [{ eventId: r.events[0]!.id }],
            evaluator: { provider: 'test', model: 'test' },
          };
        },
      },
      undefined,
      { endpoint: { port: address.port, token: coordinator.endpoint.token }, generation },
    );
    expect(finding.verdict).toBe('inconclusive');
    expect(calls).toBe(0);
  } finally {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await coordinator.close();
  }
});

it('includes the run budget in JUnit reports', async () => {
  const { junit } = await import('../src/report.js');
  const budget = new RunBudgetLedger({ modelCalls: 1 }).snapshot();
  expect(junit({ version: 1, cases: [], errors: [], exitCode: 0, runBudget: budget })).toContain(
    '&quot;modelCallsLimit&quot;:1',
  );
});

it('rejects unsupported extended fixtures when run budgets are enabled', async () => {
  const { execFile } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const result = await new Promise<{ code: number; stdout: string }>((done, reject) => {
    execFile(
      process.execPath,
      [resolve(repo, 'dist/cli.js'), 'test', '--circuit-config', 'tests/run-budget-fixtures/extended-config.ts'],
      { cwd: repo, timeout: 15000, maxBuffer: 2_000_000 },
      (error, stdout) => {
        if (error && typeof error.code !== 'number') return reject(error);
        done({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
  });
  const report = JSON.parse(result.stdout);
  expect(result.code).toBe(2);
  expect(report.errors.join(' ')).toMatch(/test.extend is unsupported with runBudget/);
  expect(report.runBudget.evaluator.calls).toBe(0);
}, 20000);

it.each(['hard', 'soft'] as const)(
  'accounts for estimated usage conservatively in %s mode',
  async (enforcement) => {
    const { startBudgetCoordinator, budgetRequest } = await import('../src/run-budget-ipc.js');
    const { createEnvironment, runAgent } = await import('../src/core.js');
    const coordinator = await startBudgetCoordinator({ cost: 1, enforcement });
    try {
      const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
      const env = {
        ...createEnvironment(),
        runBudget: { endpoint: coordinator.endpoint, generation, enforcement },
      };
      await runAgent(
        {
          name: 'estimate',
          maxModelCallCost: 0.5,
          capabilities: { tools: 'unavailable', models: 'complete', live: true },
          async execute(_input, context) {
            await context.callModel(null, async () => ({
              result: { type: 'text', text: 'x' },
              usage: { cost: 0.1, source: 'estimate', pricing: 'test' },
            }));
          },
        },
        { input: null, mode: 'live' },
        env,
      );
      expect(coordinator.snapshot().overall).toMatchObject(
        enforcement === 'hard'
          ? { spentUnits: '0', pendingUnits: '500000000', missingCosts: 1 }
          : { spentUnits: '100000000', pendingUnits: '0', missingCosts: 0 },
      );
    } finally {
      await coordinator.close();
    }
  },
);
