// A budget coordinator behind a proxy that ends a trial while one of its requests is in progress.
import { createConnection, createServer } from 'node:net';
import { budgetRequest, startBudgetCoordinator } from '../../src/run-budget-ipc.js';
import type { RunBudgetConfig } from '../../src/run-budget.js';

export async function abortingCoordinator(config: RunBudgetConfig, action: string, trial: AbortController) {
  const coordinator = await startBudgetCoordinator(config);
  const generation = (await budgetRequest(coordinator.endpoint, { action: 'generation' })).generation!;
  const proxy = createServer((client) => {
    const upstream = createConnection({ host: '127.0.0.1', port: coordinator.endpoint.port });
    client.once('data', (data) => {
      if (JSON.parse(String(data)).action === action) trial.abort();
      upstream.write(data);
    });
    upstream.pipe(client);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.address() as { port: number };
  return {
    endpoint: { port, token: coordinator.endpoint.token },
    generation,
    snapshot: coordinator.snapshot,
    async close() {
      await new Promise((resolve) => proxy.close(resolve));
      await coordinator.close();
    },
  };
}
