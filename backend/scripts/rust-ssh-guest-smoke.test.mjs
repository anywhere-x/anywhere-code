/* global AbortController */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import console from "node:console";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { createServer as tcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import { exercise } from "./rust-ssh-guest-smoke.mjs";

const host = "127.0.0.1";
const device = { id: "fixture-row", device_id: "fixture-runtime" };
const instance = "fixture-instance";
const connection = { connection_id: "fixture-engine", connection_revision: "1", kind: "builtin_local", state: "active",
  endpoint: `http://${host}:9876` };
const fixture = { ssh: { host, port: 2222, username: "fixture" }, root: "/fixture/root", pin: `SHA256:${"A".repeat(43)}` };

// What a paired Runtime answers. These are the product-shaped answers the smoke under test validates with the
// protocol's own contract (`assertDeviceIdentity` for the anonymous handshake, `assertDeviceFacts` for the Engine's
// observation). They are written out literally and deliberately do not call that contract: the fixture must not
// prove itself with the validator it is feeding. Pairing is by protocol version alone, so no digest is reported.
// The facts are the contract's complete shape: a directory is listed iff its status is `available`.
const directories = ["home", "tmp", "desktop", "downloads", "documents", "pictures", "music", "movies"];
const identity = { device_id: device.device_id, runtime_instance_id: instance, protocol_version: DEVICE_PROTOCOL_VERSION };
const facts = { ...identity, runtime_version: "0.0.0-fixture", os: "linux", arch: "x64", shell: "/bin/sh",
  directories: {}, directory_status: Object.fromEntries(directories.map(name => [name, "unknown"])),
  sandbox: "none", sandbox_reason: "SSH guest smoke fixture", scan_no_follow_symlinks: false, request_dedupe: false,
  admission_clock: { domain: "device_runtime_monotonic", clock_id: instance, sample_id: "fixture-sample",
    runtime_instance_id: instance, probe_request_id: "fixture-probe", device_sent_at: "2026-01-01T00:00:00.000Z",
    sample_expires_at: "2026-01-01T00:05:00.000Z", precision_ms: 1, max_rate_error_ppm: 1000,
    default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 } };

async function listen(t, server) {
  const sockets = new Set();
  server.prependListener("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, host);
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    for (const socket of sockets) socket.destroy();
  }));
  return server.address().port;
}

function tlsFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ssh-smoke-tls-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keyPath = join(root, "key.pem"), certPath = join(root, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Fixture",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore", timeout: 5_000 });
  const cert = readFileSync(certPath, "utf8");
  const server = httpsServer({ key: readFileSync(keyPath), cert }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(identity));
  });
  return { cert, server };
}

// The shape the real product answers with: up, and reporting the engine it started as running.
const healthy = { ok: true, engine: { state: "healthy", restarts: 0, pid: process.pid } };
async function setup(t, { start = () => {}, stop = () => ({}), liveTls = false, health = healthy,
  offlineCode = () => "HTTPS_DEVICE_UNREACHABLE" } = {}) {
  const events = [];
  const controller = new AbortController();
  const interrupted = new Error("fixture interrupt");
  const tls = liveTls ? tlsFixture(t) : undefined;
  let installed = false, running = false, busy = false, brokenTls = false;
  let confirmation, stopCount = 0, confirmationCount = 0;
  const runtimePort = await listen(t, tcpServer(socket => {
    if (brokenTls) {
      socket.resume();
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
    } else if (running && tls) tls.server.emit("connection", socket);
    else socket.destroy();
  }));
  const reply = (res, data, status = 200) => res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
    .end(JSON.stringify(data));
  const server = httpServer(async (req, res) => {
    try {
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = text ? JSON.parse(text) : {};
      const hostReceipt = { ...fixture.ssh, fingerprint: fixture.pin };
      switch (req.url) {
        case "/api/health": return reply(res, health);
        case "/api/auth/me": return reply(res, { authEnabled: false, user: { userId: "rust-ssh-guest-smoke" } });
        case "/api/engine-connections": return reply(res, { connections: [connection] });
        case "/api/devices": return reply(res, { ssh_devices_available: true, items: installed ? [{ ...device, updated_at: "fixture-version",
          type: "http", enabled: true, base_url: `https://${host}:${runtimePort}`, https_installed: true, https_runtime_mode: "manual",
          https_autostart: false, device_token_configured: true, config: { root_path: fixture.root }, ssh_management: fixture.ssh,
          tls_ca_pem: tls?.cert ?? "fixture CA" }] : [] });
        case "/api/devices/https-install/check-host": return reply(res, { ...hostReceipt, confirmation_id: "install-confirmation" });
        case "/api/devices/https-install":
          installed = true;
          return reply(res, { ...device, created: true });
        case "/api/devices/status": return reply(res, { devices: [{ ...device, type: "http", online: running,
          ...(running ? { capabilities: facts } : { error_code: offlineCode(stopCount) }) }] });
        case "/api/files/list": return reply(res, { deviceId: device.device_id, path: fixture.root, entries: [] });
        case "/api/devices/https-start/check-host":
          if (body.action === "stop") events.push(busy ? "stop-busy" : "stop-check");
          if (busy) return reply(res, { code: "HTTPS_START_BUSY" }, 409);
          confirmation = { id: `confirmation-${++confirmationCount}`, action: body.action };
          return reply(res, { ...hostReceipt, trusted: true, confirmation_id: confirmation.id });
        case "/api/devices/https-start":
          assert.deepEqual(confirmation, { id: body.confirmation_id, action: body.action });
          confirmation = undefined;
          assert.equal(busy, false);
          if (body.action === "stop") {
            events.push("stop");
            busy = true;
            const outcome = await stop({ res, attempt: ++stopCount });
            busy = false;
            running = false;
            brokenTls = outcome.brokenTls === true;
            if (outcome.errorCode) return reply(res, { code: outcome.errorCode, retryable: true }, 502);
            if (!res.destroyed) return reply(res, { ...device, stopped: true });
            return;
          }
          events.push("start-dispatched");
          busy = true;
          await start({ res, controller, interrupted, events });
          busy = false;
          running = true;
          events.push("start-finished");
          if (!res.destroyed) return reply(res, { ...device, started: true });
          return;
        default: throw new Error("unexpected fixture request");
      }
    } catch (error) {
      t.diagnostic(String(error));
      if (!res.destroyed) reply(res, { code: "FIXTURE_FAILED" }, 500);
    }
  });
  const port = await listen(t, server);
  return {
    events, interrupted, running: () => running,
    run: options => exercise({ port, fixture: { ...fixture, httpsPort: runtimePort }, password: "test-fixture-password",
      signal: controller.signal, ...options }),
  };
}

test("an interrupted start waits for the dispatched RPC before confirming and stopping the Runtime", { timeout: 5_000 }, async t => {
  const fixture = await setup(t, { start: async ({ controller, interrupted }) => {
    controller.abort(interrupted);
    await delay(100);
  } });
  await assert.rejects(fixture.run(), fixture.interrupted);
  assert.deepEqual(fixture.events, ["start-dispatched", "start-finished", "stop-check", "stop"]);
  assert.equal(fixture.running(), false);
});

test("a lost start reply retries busy cleanup and a lost stop reply with fresh confirmations", { timeout: 5_000 }, async t => {
  const fixture = await setup(t, {
    start: async ({ res, controller, interrupted, events }) => {
      controller.abort(interrupted);
      res.destroy();
      // Hold the lock until the first cleanup preflight observes it, with a fixture backstop.
      for (let attempt = 0; attempt < 100 && !events.includes("stop-busy"); attempt++) await delay(5);
    },
    stop: ({ res, attempt }) => {
      if (attempt === 1) res.destroy();
      return {};
    },
  });
  await assert.rejects(fixture.run({ cleanupRetryDelay: 20, cleanupTimeout: 1_000 }), /did not return a complete JSON response/);
  assert.deepEqual(fixture.events, ["start-dispatched", "stop-busy", "start-finished", "stop-check", "stop", "stop-check", "stop"]);
  assert.equal(fixture.running(), false);
});

test("cleanup stops retrying after its deadline and reports the unresolved Runtime", { timeout: 5_000 }, async t => {
  const release = Promise.withResolvers();
  const fixture = await setup(t, { start: async ({ controller, interrupted }) => {
    controller.abort(interrupted);
    await release.promise;
  } });
  const log = t.mock.method(console, "error", () => {});
  try {
    await assert.rejects(fixture.run({ startTimeout: 200, cleanupRetryDelay: 20, cleanupTimeout: 150 }), /did not return a complete JSON response/);
    assert.equal(fixture.events[0], "start-dispatched");
    assert.ok(fixture.events.filter(event => event === "stop-busy").length > 1);
    assert.ok(!fixture.events.includes("stop"));
    assert.match(log.mock.calls[0]?.arguments[0] ?? "", /退出清理未确认/);
  } finally { release.resolve(); }
});

test("a stop receipt keeps cleanup armed when TLS offline verification fails", { timeout: 5_000 }, async t => {
  const fixture = await setup(t, { liveTls: true, stop: ({ attempt }) => ({ brokenTls: attempt === 1 }) });
  await assert.rejects(fixture.run(), /Could not establish the expected offline TLS state/);
  assert.deepEqual(fixture.events, ["start-dispatched", "start-finished", "stop-check", "stop", "stop-check", "stop"]);
  assert.equal(fixture.running(), false);
});

test("Engine unreachability cannot confirm that the Runtime stopped", { timeout: 5_000 }, async t => {
  const fixture = await setup(t, { liveTls: true,
    offlineCode: stops => stops ? "ENGINE_UNREACHABLE" : "HTTPS_DEVICE_UNREACHABLE" });
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(fixture.run(), /Engine did not confirm the Runtime is offline \(ENGINE_UNREACHABLE\)/);
  assert.deepEqual(fixture.events, ["start-dispatched", "start-finished", "stop-check", "stop", "stop-check", "stop"]);
  assert.match(log.mock.calls[0]?.arguments[0] ?? "", /退出清理未确认.*ENGINE_UNREACHABLE/);
});

test("an ambiguous stop failure in cleanup retries with a fresh confirmation", { timeout: 5_000 }, async t => {
  const fixture = await setup(t, {
    start: ({ controller, interrupted }) => controller.abort(interrupted),
    stop: ({ attempt }) => attempt === 1 ? { errorCode: "SSH_DEVICE_RUNTIME_STOP_FAILED" } : {},
  });
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(fixture.run({ cleanupRetryDelay: 20, cleanupTimeout: 1_000 }), fixture.interrupted);
  assert.deepEqual(fixture.events, ["start-dispatched", "start-finished", "stop-check", "stop", "stop-check", "stop"]);
  assert.equal(log.mock.calls.length, 0);
  assert.equal(fixture.running(), false);
});

test("a short password does not match a JSON boolean", { timeout: 5_000 }, async t => {
  const fixture = await setup(t, { liveTls: true });
  await fixture.run({ password: "true" });
  assert.deepEqual(fixture.events, ["start-dispatched", "start-finished", "stop-check", "stop"]);
});

test("a short password echoed as a JSON string is rejected", { timeout: 5_000 }, async t => {
  const fixture = await setup(t, { health: { ...healthy, nested: ["true"] } });
  await assert.rejects(fixture.run({ password: "true" }), /contained credential material/);
  assert.deepEqual(fixture.events, []);
});

test("a foreground process-group SIGINT leaves the coordinator's Engine alive through cleanup", {
  skip: process.platform === "win32", timeout: 8_000,
}, async () => {
  const smoke = JSON.stringify(new URL("./rust-ssh-guest-smoke.mjs", import.meta.url).href);
  const engineSource = `
    process.on("message", message => {
      if (message === "stop-check") process.send("engine-alive");
      if (message === "close") process.disconnect();
    });
    process.send("engine-ready");
  `;
  const coordinator = `
    import assert from "node:assert/strict";
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { readFileSync } from "node:fs";
    import { withCoordinatorSignals } from ${smoke};
    const timeout = AbortSignal.timeout(4_000);
    await withCoordinatorSignals(async signal => {
      assert.equal(readFileSync(0, "utf8"), "fixture-stdin\\n");
      const engine = spawn(process.execPath, ["--eval", ${JSON.stringify(engineSource)}], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const exited = once(engine, "close");
      try {
        const [ready] = await once(engine, "message", { signal: timeout });
        assert.equal(ready, "engine-ready");
        const cancelled = once(signal, "abort", { signal: timeout });
        console.log("send-foreground-sigint");
        await cancelled;
        const reply = once(engine, "message", { signal: timeout });
        engine.send("stop-check");
        const [result] = await reply;
        assert.equal(result, "engine-alive");
        engine.send("close");
        assert.deepEqual(await exited, [0, null]);
        console.log("cleanup-completed");
      } finally {
        if (engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
        await exited;
      }
    });
  `;
  const frontSource = `
    import { runInCoordinator } from ${smoke};
    process.exitCode = await runInCoordinator(["--input-type=module", "--eval", ${JSON.stringify(coordinator)}]);
  `;
  const front = spawn(process.execPath, ["--input-type=module", "--eval", frontSource], {
    detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(front, "close");
  front.stdin.on("error", () => {});
  front.stdin.end("fixture-stdin\n");
  let stdout = "", stderr = "", signalled = false;
  front.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  front.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
    if (signalled || !stdout.includes("send-foreground-sigint\n")) return;
    signalled = true;
    process.kill(-front.pid, "SIGINT");
  });
  try {
    const [code, signal] = await exited;
    assert.equal(signalled, true, stderr);
    assert.match(stdout, /cleanup-completed\n/, stderr);
    assert.deepEqual([code, signal], [130, null], stderr);
  } finally {
    if (front.exitCode === null && front.signalCode === null) front.kill("SIGKILL");
    await exited;
  }
});
