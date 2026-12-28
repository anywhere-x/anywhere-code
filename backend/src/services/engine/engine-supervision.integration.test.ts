/** The backend keeps its own engine alive: an engine killed behind its back is replaced and the product reports it. */
import fs from "node:fs";
import path from "node:path";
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
// A replacement normally reports readiness in one to two seconds. The deadline must also hold a
// slow machine: the SDK gives one launch thirty seconds before it calls the attempt failed, and
// the supervision then waits out a backoff step before the next, so the budget is two whole
// attempts with room to spare rather than the time a healthy recovery takes.
const RECOVERY_DEADLINE_MS = 90_000;

/** Sample the health probe until it settles on the expected state; return every state seen on the way. */
async function recover(baseUrl: string, killedPid: number, output: () => string = () => ""): Promise<{ seen: string[]; final: Health }> {
  const seen: string[] = [];
  const deadline = Date.now() + RECOVERY_DEADLINE_MS;
  for (;;) {
    const current = await health(baseUrl);
    if (seen.at(-1) !== current.engine.state) seen.push(current.engine.state);
    // Recovered means a different process is running and reported healthy, not merely a state word.
    if (current.engine.state === "healthy" && current.engine.pid !== null && current.engine.pid !== killedPid) return { seen, final: current };
    if (Date.now() > deadline) throw new Error(`Engine did not recover: last ${JSON.stringify(current)}; states seen ${seen.join(" -> ")}; backend output:\n${output()}`);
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
    // What the product promises is the way back, not who notices the death first: between the kill
    // and the first sample below, the backend may already have reported degraded, and on a loaded
    // machine it usually has. `degraded` on the way and `healthy` at the end are the promise.
    const { seen, final } = await recover(address.baseUrl, before.engine.pid!, fixture.output);

    expect(seen).toContain("degraded");
    expect(seen.at(-1)).toBe("healthy");
    expect(final.engine.pid).not.toBe(before.engine.pid);
    expect(final.engine.restarts).toBe(1);
    expect(await fixture.stop()).toBe(0);
  } finally { await fixture.cleanup(); }
}, 200_000);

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
}, 200_000);

// A second fault soon after the first is the second attempt, not a fresh first one: the backend
// counts it as such and answers it on the backoff instead of at once. What the test can read
// without racing the engine's own start time is the count, which the product reports itself:
// two faults in one unstable run leave `restarts` at two. A duration would only measure how fast
// this machine starts a process, which is not what the product promises.

it("answers a first exit at once and a second one after a backoff, recovering from both", async () => {
  const fixture = createRustBackendFixture("supervision-backoff-fixture");
  try {
    await fixture.launch(true);
    const { baseUrl } = fixture.address()!;
    const first = await health(baseUrl);
    process.kill(first.engine.pid!, "SIGKILL");
    const afterFirst = await recover(baseUrl, first.engine.pid!, fixture.output);
    expect(afterFirst.final.engine.restarts).toBe(1);

    // The second kill lands well inside the stable-run interval, so the backend must count it as
    // the second attempt of the same unstable run.
    process.kill(afterFirst.final.engine.pid!, "SIGKILL");
    const afterSecond = await recover(baseUrl, afterFirst.final.engine.pid!, fixture.output);
    expect(afterSecond.final.engine.restarts).toBe(2);
    expect(afterSecond.final.engine.pid).not.toBe(afterFirst.final.engine.pid);
    // The backend said so out loud: the second replacement waited out a backoff step.
    expect(fixture.output()).toMatch(/restart 2 in 1000ms/);
    expect(await fixture.stop()).toBe(0);
  } finally { await fixture.cleanup(); }
}, 200_000);

/** The product's own record of where its engine is, read over HTTP: what every session is bound to. */
async function builtinEndpoint(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/engine-connections`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
  if (!response.ok) throw new Error(`Connections answered ${response.status}`);
  const body = await response.json() as { connections: { kind: string; endpoint: string }[] };
  const builtin = body.connections.filter((connection) => connection.kind === "builtin_local");
  if (builtin.length !== 1) throw new Error(`Expected one built-in connection, found ${builtin.length}`);
  return builtin[0]!.endpoint;
}

/** Ask the engine at an address whether it is alive: the engine's own word, not the product's. */
async function engineAliveAt(endpoint: string): Promise<boolean> {
  const response = await fetch(`${endpoint}/healthz`, { redirect: "error", signal: AbortSignal.timeout(2_000) }).catch(() => undefined);
  return Boolean(response?.ok);
}

it("a replacement is reached at its new address: the built-in connection follows the engine that is running", async () => {
  const fixture = createRustBackendFixture("supervision-endpoint-fixture");
  try {
    await fixture.launch(true);
    const { baseUrl } = fixture.address()!;
    const before = await health(baseUrl);
    const first = await builtinEndpoint(baseUrl);
    expect(await engineAliveAt(first)).toBe(true);

    process.kill(before.engine.pid!, "SIGKILL");
    await recover(baseUrl, before.engine.pid!, fixture.output);

    // The engine picks a new port each time, and the old one is gone with the process. The
    // connection every session is bound to must name the engine that is running now: a product
    // that reports healthy while its connection still points at a dead port serves nothing.
    // Recovered means a different address is recorded there and an engine answers on it.
    await expect.poll(async () => {
      const current = await builtinEndpoint(baseUrl);
      return current !== first && (await engineAliveAt(current));
    }, { timeout: 5_000 }).toBe(true);
    // Read the address back as a string: a poll matcher does not hand its subject back.
    const reached = await builtinEndpoint(baseUrl);
    expect(reached).not.toBe(first);
    expect(await engineAliveAt(reached)).toBe(true);
    expect(await engineAliveAt(first)).toBe(false);
    expect(await fixture.stop()).toBe(0);
  } finally { await fixture.cleanup(); }
}, 200_000);

// The engine is handed its deployment configuration as a file in its data directory, and that file
// holds the transport private key and the master key in clear text. The engine reads it once, before
// it announces readiness, and never opens it again; the product removes it as soon as the engine is
// up, so that no copy of the root key material outlives the process that needed it. The identity
// record beside it is where the material is meant to live, and it stays: removing it is the rotation.
it("the engine's launch configuration, with the keys in clear text, is gone once the engine is serving", async () => {
  const fixture = createRustBackendFixture("supervision-launch-config-fixture");
  try {
    await fixture.launch(true);
    const { baseUrl } = fixture.address()!;
    const engineDir = path.join(fixture.root, "engine");
    const configPath = path.join(engineDir, "engine-config.json");

    // The product wrote the file to start the engine: the launch cannot happen without it.
    expect(fs.existsSync(path.join(engineDir, "engine.db"))).toBe(true);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(path.join(engineDir, "local-identity.json"))).toBe(true);
    // Nothing under the profile still carries the launch file, under any other name.
    const leftovers: string[] = [];
    const walk = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === "engine-config.json") leftovers.push(full);
      }
    };
    walk(path.dirname(fixture.root));
    expect(leftovers).toEqual([]);

    // The file is gone and the engine that was started from it still serves: what it needed from
    // the file it keeps in memory. This is the installed binary, not the source, reading a file
    // that is no longer there.
    const before = await health(baseUrl);
    expect(before).toMatchObject({ ok: true, engine: { state: "healthy" } });
    const endpoint = await builtinEndpoint(baseUrl);
    expect(await engineAliveAt(endpoint)).toBe(true);
    // Asked again: each request is a fresh one to the running process, which answers with the file gone.
    expect(await engineAliveAt(endpoint)).toBe(true);

    // The engine dies and is replaced: the replacement is started from the file again, and the
    // product removes it again. A file left behind by a crash is the very copy this guards against.
    process.kill(before.engine.pid!, "SIGKILL");
    await recover(baseUrl, before.engine.pid!, fixture.output);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(await engineAliveAt(await builtinEndpoint(baseUrl))).toBe(true);
    expect(await fixture.stop()).toBe(0);
  } finally { await fixture.cleanup(); }
}, 200_000);
