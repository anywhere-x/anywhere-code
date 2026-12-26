/** The backend keeps its own engine alive: an engine killed behind its back is replaced and the product reports it. */
import { expect, it } from "vitest";
import { createRustBackendFixture } from "../../../test-fixtures/rust-backend";

interface Health { ok: boolean; engine: { state: "starting" | "healthy" | "degraded" | "stopped"; restarts: number; pid: number | null } }

// The product's own account of its engine, read over HTTP: a durable fact, not a log line.
async function health(baseUrl: string): Promise<Health> {
  const response = await fetch(`${baseUrl}/api/health`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
  if (!response.ok) throw new Error(`Health probe answered ${response.status}`);
  return await response.json() as Health;
}

const POLL_INTERVAL_MS = 50;
const RECOVERY_DEADLINE_MS = 30_000;

/** Sample the health probe until it settles on the expected state; return every state seen on the way. */
async function recover(baseUrl: string, killedPid: number): Promise<{ seen: string[]; final: Health }> {
  const seen: string[] = [];
  const deadline = Date.now() + RECOVERY_DEADLINE_MS;
  for (;;) {
    const current = await health(baseUrl);
    if (seen.at(-1) !== current.engine.state) seen.push(current.engine.state);
    // Recovered means a different process is running and reported healthy, not merely a state word.
    if (current.engine.state === "healthy" && current.engine.pid !== null && current.engine.pid !== killedPid) return { seen, final: current };
    if (Date.now() > deadline) throw new Error(`Engine did not recover: last ${JSON.stringify(current)}; states seen ${seen.join(" -> ")}`);
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

it("restarts the engine after it is killed, reporting degraded until a different process is healthy", async () => {
  const fixture = createRustBackendFixture("supervision-fixture");
  try {
    await fixture.launch(true);
    const address = fixture.address()!;
    const before = await health(address.baseUrl);
    expect(before).toMatchObject({ ok: true, engine: { state: "healthy", restarts: 0 } });
    expect(before.engine.pid).toBeGreaterThan(0);

    // The engine dies the way a crash looks to the backend: no exit handshake, nothing graceful.
    process.kill(before.engine.pid!, "SIGKILL");
    const { seen, final } = await recover(address.baseUrl, before.engine.pid!);

    expect(seen[0]).toBe("healthy");
    expect(seen).toContain("degraded");
    expect(seen.at(-1)).toBe("healthy");
    expect(final.engine.pid).not.toBe(before.engine.pid);
    expect(final.engine.restarts).toBe(1);
    expect(await fixture.stop()).toBe(0);
  } finally { await fixture.cleanup(); }
}, 60_000);

it("does not count a stop as a fault: the backend exits cleanly and starts no replacement", async () => {
  const fixture = createRustBackendFixture("supervision-stop-fixture");
  try {
    await fixture.launch(true);
    const { baseUrl } = fixture.address()!;
    const before = await health(baseUrl);
    // The stop is the product's own graceful exit, which stops the engine it asked for.
    expect(await fixture.stop()).toBe(0);
    expect(fixture.output()).not.toContain("engine exited without being stopped");
    expect(fixture.output()).toContain(`engine stopped: `);
    // Nothing the backend started is left behind holding the profile.
    expect(() => process.kill(before.engine.pid!, 0)).toThrow();
  } finally { await fixture.cleanup(); }
}, 60_000);

// A second fault soon after the first is answered on the backoff, not at once: the first restart is
// only the engine's own startup, the second waits a full second before it begins. What is asserted
// is the relation between the two, with room for a slow machine, not either duration on its own.
const BACKOFF_STEP_MS = 1_000;

it("answers a first exit at once and a second one after a backoff, recovering from both", async () => {
  const fixture = createRustBackendFixture("supervision-backoff-fixture");
  try {
    await fixture.launch(true);
    const { baseUrl } = fixture.address()!;
    const first = await health(baseUrl);
    const firstKilledAt = Date.now();
    process.kill(first.engine.pid!, "SIGKILL");
    const afterFirst = await recover(baseUrl, first.engine.pid!);
    const firstRecoveredIn = Date.now() - firstKilledAt;
    expect(afterFirst.final.engine.restarts).toBe(1);

    const secondKilledAt = Date.now();
    process.kill(afterFirst.final.engine.pid!, "SIGKILL");
    const afterSecond = await recover(baseUrl, afterFirst.final.engine.pid!);
    const secondRecoveredIn = Date.now() - secondKilledAt;
    expect(afterSecond.final.engine.restarts).toBe(2);
    expect(afterSecond.final.engine.pid).not.toBe(afterFirst.final.engine.pid);

    // The first is immediate: recovery is the engine's own startup alone. The second carries the
    // backoff, so it took at least most of a step longer than the first, whatever a slow start costs.
    expect(firstRecoveredIn).toBeLessThan(BACKOFF_STEP_MS);
    expect(secondRecoveredIn - firstRecoveredIn).toBeGreaterThanOrEqual(BACKOFF_STEP_MS / 2);
    expect(await fixture.stop()).toBe(0);
  } finally { await fixture.cleanup(); }
}, 90_000);
