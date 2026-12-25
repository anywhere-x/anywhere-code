/**
  * Bounded parallel execution.
 *
  * Why this exists: after device passthrough, "handle many devices/paths at once" became a set of
  * single-device calls on the product side (the engine has no batch endpoints any more), and without a
  * limit that fires N HTTP requests at the engine and devices at once. The limit is product-side
 */

/**
  * Run `items` with `limit` concurrent workers, returning results in input order.
 *
  * The only difference from `Promise.all(items.map(...))` is the concurrency cap; errors are not
  * aggregated away — a throwing worker propagates (callers that need per-item isolation catch inside).
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const effective = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  async function runner(): Promise<void> {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: effective }, () => runner()));
  return results;
}
