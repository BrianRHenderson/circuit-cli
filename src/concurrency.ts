/** How many judge calls run at once when nothing else is set: quick with a hosted model, bearable for a local one. */
export const DEFAULT_JUDGE_CONCURRENCY = 4;

export function checkConcurrency(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error('concurrency must be a positive whole number.');
  return limit;
}

/** Like `Promise.all(items.map(run))` with at most `limit` running. After a failure, no other item starts. */
export async function mapConcurrently<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  checkConcurrency(limit);
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index]!, index);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
