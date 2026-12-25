import type { SessionStatusItem } from "../api";

/** All sidebar sessions retain status/notifications, with bounded parallelism and isolated failures. */
export async function fetchSessionStatusBatches(
  ids: readonly string[],
  fetchBatch: (ids: string[]) => Promise<SessionStatusItem[]>,
  assertCurrent: () => void,
  concurrency = 4,
): Promise<SessionStatusItem[]> {
  const batches: SessionStatusItem[][] = [];
  let nextOffset = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.ceil(ids.length / 200)) }, async () => {
    while (nextOffset < ids.length) {
      assertCurrent();
      const offset = nextOffset;
      nextOffset += 200;
      const chunk = ids.slice(offset, offset + 200);
      try {
        const reply = await fetchBatch(chunk);
        assertCurrent();
        batches[offset / 200] = reply;
      } catch (error) {
        assertCurrent();
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        batches[offset / 200] = chunk.map(id => ({ id, session_id: id, result: "unavailable" }));
      }
    }
  }));
  return batches.flat();
}
