/**
 * Product backend clock correction: estimate the local offset from ``server_time`` in API
 * responses, and from then on every "now" that must line up with a server timestamp goes through
 * ``serverNow()``.
 *
 * Before any sample the offset is 0 and behavior matches ``Date.now()``.
 * Local TTL / debounce / click guards still use the local clock and do not go through here.
 */

let offsetMs = 0;

/**Refresh the offset with one server ISO time. ``sampledAtMs`` is the local instant when the response arrived. */
export function syncServerClock(
  serverTime: string,
  sampledAtMs: number = Date.now(),
): boolean {
  const serverMs = Date.parse(serverTime);
  if (!Number.isFinite(serverMs) || !Number.isFinite(sampledAtMs)) return false;
  offsetMs = serverMs - sampledAtMs;
  return true;
}

/**The currently estimated server time (ms). Before correction it equals the local ``Date.now()``. */
export function serverNow(atMs: number = Date.now()): number {
  return atMs + offsetMs;
}

/**Unit-test reset; production code must not call this. */
export function _resetServerClockForTest(): void {
  offsetMs = 0;
}
