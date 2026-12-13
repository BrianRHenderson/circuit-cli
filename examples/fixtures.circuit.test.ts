import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, expect, type TrialEnvironment } from '../src/index.js';

// A disposable file-backed store with a fake HTTP boundary and queue.
async function customerFixture(env: TrialEnvironment) {
  const dir = await mkdtemp(join(tmpdir(), 'circuit-customers-'));
  env.onCleanup(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'customers.json');
  await writeFile(db, '[]');
  const cache = new Set<string>(),
    queue: string[] = [],
    memory = new Map<string, string>();
  const api = async (id: string) => new Response(JSON.stringify({ id }), { status: 200 });
  async function add(id: string, reject = false) {
    if (cache.has(id)) return;
    const before = await readFile(db, 'utf8');
    const customer = await (await api(id)).json();
    await writeFile(db, JSON.stringify([...JSON.parse(before), customer]));
    try {
      if (reject) throw Error('Queue offline');
      queue.push(id);
      cache.add(id);
      memory.set('last', id);
    } catch (error) {
      await writeFile(db, before);
      throw error;
    }
  }
  return { queue, memory, cache, add, rows: async () => JSON.parse(await readFile(db, 'utf8')) };
}
test('creates a disposable customer once per trial', { trials: 3, concurrency: 2 }, async (env) => {
  const fixture = await customerFixture(env);
  expect(await fixture.rows()).toEqual([]);
  await expect(fixture.add('A', true)).rejects.toThrow('offline');
  expect(fixture.cache.size).toBe(0);
  expect(await fixture.rows()).toEqual([]);
  await fixture.add('A');
  await fixture.add('A');
  expect(fixture.memory.get('last')).toBe('A');
  expect(await fixture.rows()).toEqual([{ id: 'A' }]);
  expect(fixture.queue).toEqual(['A']);
});
