/* global AbortController, AbortSignal */
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import console from "node:console";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { createInterface } from "node:readline";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL, URL } from "node:url";

const host = "127.0.0.1";
const owner = "rust-ssh-guest-smoke";
const backendDir = resolve(import.meta.dirname, "..");
const requireFixture = createRequire(import.meta.url);
const responseLimit = 2 * 1024 * 1024;
const usage = `Usage: node --import tsx scripts/rust-ssh-guest-smoke.mjs [--check-inputs]

Required environment:
  ANYWHERE_ENGINE_BIN       Absolute path of the matching local Rust Engine
  AW_GUEST_RUST_ARTIFACTS    Absolute directory containing the Linux x64 archive and manifest
  AW_GUEST_SSH_PORT          Fixed 127.0.0.1 port forwarding to the isolated guest sshd
  AW_GUEST_HTTPS_PORT        Fixed 127.0.0.1 TCP passthrough to the same guest HTTPS port
  AW_GUEST_SSH_USER          Dedicated guest user with a nonzero UID
  AW_GUEST_SSH_PIN           Independently verified SHA256 SSH host fingerprint
  AW_GUEST_ROOT              Absolute canonical path to the guest's dedicated writable data root

Supply the guest password as a single line on stdin from a private source.
Completion verifies that the Runtime stopped. The guest owner removes the installation data.
--check-inputs validates local inputs and the Rust archive without reading stdin or connecting.`;

class SmokeError extends Error {}
class SmokeHttpError extends SmokeError {
  constructor(path, status, code) {
    super(`${path} returned HTTP ${status} (${code})`);
    this.status = status;
    this.code = code;
  }
}
class SmokeRpcError extends SmokeError {
  constructor(path, error) {
    super(`${path} did not return a complete JSON response (${safeCode(error?.code)})`);
  }
}
function requireFact(ok, message) {
  if (!ok) throw new SmokeError(message);
}
function portInput(name) {
  const value = process.env[name];
  requireFact(typeof value === "string" && /^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535,
    `${name} must be a valid port`);
  return Number(value);
}

async function inputs() {
  const engine = process.env.ANYWHERE_ENGINE_BIN;
  const directory = process.env.AW_GUEST_RUST_ARTIFACTS;
  const username = process.env.AW_GUEST_SSH_USER;
  const pin = process.env.AW_GUEST_SSH_PIN;
  const root = process.env.AW_GUEST_ROOT;
  requireFact(engine && isAbsolute(engine), "ANYWHERE_ENGINE_BIN must be an absolute executable path");
  requireFact(directory && isAbsolute(directory), "AW_GUEST_RUST_ARTIFACTS must be an absolute directory");
  requireFact(username && username !== "root" && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(username), "AW_GUEST_SSH_USER must name a dedicated non-root account");
  requireFact(typeof pin === "string" && /^SHA256:[A-Za-z0-9+/]{43}$/.test(pin), "AW_GUEST_SSH_PIN must be a pre-verified SSH fingerprint");
  requireFact(root && root !== "/" && posix.isAbsolute(root) && posix.resolve(root) === root && !/\p{Cc}/u.test(root)
    && Buffer.byteLength(root) <= 4095, "AW_GUEST_ROOT must be a canonical absolute guest data root");
  const sshPort = portInput("AW_GUEST_SSH_PORT");
  const httpsPort = portInput("AW_GUEST_HTTPS_PORT");
  requireFact(sshPort !== httpsPort, "The SSH and HTTPS forwards must use distinct ports");
  try { await access(engine, constants.X_OK); }
  catch { throw new SmokeError("The Rust Engine executable is unavailable"); }
  const { readRustDeviceArtifact } = requireFixture("../src/services/ssh-device-transport.ts");
  try { await readRustDeviceArtifact(directory, true); }
  catch (error) {
    if (error?.code === "SSH_DEVICE_ARTIFACT_INCOMPATIBLE") {
      throw new SmokeError("The Linux Rust archive uses a different Device contract than the current SDK");
    }
    throw new SmokeError("The paired Rust archive and manifest did not pass verification");
  }
  return { engine, directory: await realpath(directory), root, pin, httpsPort, ssh: { host, port: sshPort, username } };
}

async function readPassword(signal) {
  requireFact(!process.stdin.isTTY, "Read the fixture password on stdin from a private source");
  const chunks = [];
  let bytes = 0;
  const abort = () => process.stdin.destroy(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
      bytes += chunk.length;
      requireFact(bytes <= 8194, "The fixture password is too large");
    }
    const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
    requireFact(password.length && Buffer.byteLength(password) <= 8192 && !/[\r\n\0]/.test(password), "Expected a single fixture password on stdin");
    return password;
  } finally {
    signal.removeEventListener("abort", abort);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function loopbackPort(baseUrl) {
  const url = new URL(baseUrl);
  requireFact(url.protocol === "http:" && url.hostname === host && Number(url.port) > 0 && url.origin === baseUrl,
    "Expected a literal loopback HTTP origin");
  return Number(url.port);
}

function readJson({ transport = httpRequest, port, path, body, signal, timeout = 15_000, ca }) {
  const encoded = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = transport({ hostname: host, port, path, agent: false, method: encoded === undefined ? "GET" : "POST",
      headers: encoded === undefined ? undefined : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(encoded) },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      ...(transport === httpsRequest && { ca, rejectUnauthorized: true }) }, res => {
      const chunks = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        size += chunk.length;
        if (size > responseLimit) { res.destroy(new SmokeError("Response exceeded the size limit")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve({ status: res.statusCode, data, headers: res.headers });
        } catch { reject(new SmokeError(`Expected JSON from ${path} (HTTP ${res.statusCode})`)); }
      });
    });
    req.on("error", reject);
    req.end(encoded);
  });
}

function safeCode(value) {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : "unknown";
}

function containsCredential(data, password) {
  const values = [data];
  while (values.length) {
    const item = values.pop();
    if (typeof item === "string") {
      if (item === password || (password.length >= 16 && item.includes(password)) || item.includes("PRIVATE KEY")) return true;
    } else if (item && typeof item === "object") {
      for (const [key, value] of Object.entries(item)) values.push(key, value);
    }
  }
  return false;
}

async function startBackend({ scratch, env, engineUrl, archiveDirectory, freeFixturePort, stopNodeBackend }) {
  loopbackPort(engineUrl);
  const port = await freeFixturePort();
  const launchId = randomUUID();
  const config = join(scratch, "product.yaml");
  await writeFile(config, "{}\n", { mode: 0o600 });
  const child = spawn(process.execPath, ["--import", pathToFileURL(requireFixture.resolve("tsx")).href, join(backendDir, "src/index.ts")], {
    cwd: backendDir, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...env, HOST: host, PORT: String(port), NODE_ENV: "test", ANYWHERE_HOST_ENGINE: "1", ANYWHERE_ENGINE_RUNTIME: "0",
      ANYWHERE_ENGINE_URL: engineUrl, ANYWHERE_DESKTOP_RUST_DEVICE_RUNTIME: archiveDirectory,
      ANYWHERE_PRODUCT_CONFIG: config, ANYWHERE_PRODUCT_DATA_ROOT: join(scratch, "profile"), ANYWHERE_GLOBAL_HOME: env.HOME,
      ANYWHERE_DEFAULT_USER_ID: owner, ANYWHERE_DEV_LAUNCH_ID: launchId },
  });
  const closed = new Promise(resolve => child.once("close", (...result) => resolve(result)));
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    child.once("error", () => reject(new SmokeError("Could not launch the product backend")));
    lines.on("line", line => {
      if (!line.startsWith("[startup] ")) return;
      let fact;
      try { fact = JSON.parse(line.slice("[startup] ".length)); }
      catch { reject(new SmokeError("Invalid product startup receipt")); return; }
      if (fact.phase !== "backend_ready") return;
      if (fact.launch_id !== launchId || fact.pid !== child.pid || fact.host !== host || fact.port !== port || fact.status !== "completed") {
        reject(new SmokeError("Product readiness did not match the isolated launch"));
      } else resolve();
    });
  });
  async function stop() {
    const timer = setTimeout(() => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) { if (error.code !== "ESRCH") child.kill("SIGKILL"); }
    }, 20_000);
    try { requireFact(await stopNodeBackend(child) === 0, "Product backend did not exit cleanly"); }
    finally { await closed; clearTimeout(timer); lines.close(); }
  }
  let timer;
  try {
    await Promise.race([ready, closed.then(([code, signal]) => { throw new SmokeError(`Product backend exited before readiness (${code ?? signal})`); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new SmokeError("Product readiness timed out")), 45_000); })]);
    return { port, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  } finally { clearTimeout(timer); }
}

async function awaitOffline(httpsPort, ca, signal) {
  const deadline = performance.now() + 10_000;
  for (;;) {
    signal?.throwIfAborted();
    try { await readJson({ transport: httpsRequest, port: httpsPort, path: "/v1/device/identity", ca, timeout: 2_000, signal }); }
    catch (error) {
      signal?.throwIfAborted();
      // A passthrough may close as soon as the guest port refuses the TCP connection.
      if (["ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(error.code)) return;
      throw new SmokeError(`Could not establish the expected offline TLS state (${safeCode(error.code)})`);
    }
    requireFact(performance.now() < deadline, "The guest Runtime continued answering over TLS");
    await delay(250, undefined, { signal });
  }
}

export async function exercise({ port, fixture, password, signal, engineUrl,
  startTimeout = 145_000, cleanupTimeout = 240_000, cleanupRetryDelay = 500 }) {
  const { ssh, httpsPort, root, pin } = fixture;
  const endpoint = new URL(`https://${host}:${httpsPort}`).origin;
  let id, deviceId, connection, ca, maybeRunning = false;
  async function api(path, body, { timeout, requestSignal = signal, receipt = false } = {}) {
    let response;
    try { response = await readJson({ port, path, body, signal: requestSignal, timeout }); }
    catch (error) {
      requestSignal?.throwIfAborted();
      throw new SmokeRpcError(path, error);
    }
    requireFact(!containsCredential(response.data, password), "The product response contained credential material");
    if (response.status !== 200) throw new SmokeHttpError(path, response.status, safeCode(response.data?.code));
    if (receipt) requireFact(response.headers["cache-control"] === "no-store", `${path} must return a non-cacheable receipt`);
    return response.data;
  }
  async function catalogue(requestSignal = signal) {
    const { items, ssh_devices_available: available } = await api("/api/devices", undefined, { requestSignal });
    requireFact(available === true && Array.isArray(items), "Product did not enable the trusted SSH host");
    return items;
  }
  async function managedDevice(requestSignal) {
    const matches = (await catalogue(requestSignal)).filter(row => row.id === id || row.device_id === deviceId || row.base_url === endpoint);
    requireFact(matches.length === 1 && matches[0].id === id && matches[0].device_id === deviceId, "Expected exactly one catalogue row for this installation");
    return matches[0];
  }
  async function manage(action, cleanupSignal) {
    const preflightSignal = cleanupSignal ?? signal;
    const row = await managedDevice(preflightSignal);
    const target = { id, connection_id: connection.connection_id, ...(action === "stop" && { action }) };
    const check = await api("/api/devices/https-start/check-host", { ...target, expected_updated_at: row.updated_at,
      expected_connection_revision: connection.connection_revision }, { receipt: true, requestSignal: preflightSignal });
    requireFact(check.trusted === true && check.host === host && check.port === ssh.port && check.fingerprint === pin
      && typeof check.confirmation_id === "string", "Management confirmation did not match the approved guest pin");
    preflightSignal.throwIfAborted();
    if (action === "start") maybeRunning = true;
    // Wait for a dispatched RPC on its own budget. Client cancellation does not release the product's lock.
    return api("/api/devices/https-start", { ...target, confirmation_id: check.confirmation_id, password },
      { timeout: action === "start" ? startTimeout : 90_000, requestSignal: cleanupSignal ?? null, receipt: true });
  }
  async function status(timeout, requestSignal = signal) {
    const facts = await api("/api/devices/status", { device_id: deviceId, connection_id: connection.connection_id }, { timeout, requestSignal });
    const row = facts.devices?.find(item => item.device_id === deviceId);
    requireFact(row?.type === "http", "Engine status did not include the installed device");
    return row;
  }
  function tlsIdentity(ca, timeout) {
    return readJson({ transport: httpsRequest, port: httpsPort, path: "/v1/device/identity", ca, timeout, signal });
  }
  async function reportStartFailure(ca) {
    const [engine, tls] = await Promise.allSettled([status(10_000), tlsIdentity(ca, 5_000)]);
    const row = engine.status === "fulfilled" ? engine.value : undefined;
    const tlsReachable = tls.status === "fulfilled" && tls.value.status === 200;
    const facts = tlsReachable ? tls.value.data : undefined;
    const instance = row?.capabilities?.runtime_instance_id;
    const kind = row?.capabilities?.kind;
    console.error("启动失败探测", JSON.stringify({
      engineReachable: row?.online === true,
      engineErrorCode: row ? safeCode(row.error_code) : "unknown",
      tlsReachable,
      tlsErrorCode: tls.status === "rejected" ? safeCode(tls.reason?.code) : undefined,
      kind: ["run", "local"].includes(kind) ? kind : undefined,
      deviceMatches: row?.capabilities?.device_id === deviceId && facts?.device_id === deviceId,
      instanceMatches: typeof instance === "string" && instance.length > 0 && instance === facts?.runtime_instance_id,
    }));
  }
  const sameReceipt = row => row?.id === id && row.device_id === deviceId;
  async function verifyOffline(verificationSignal) {
    await awaitOffline(httpsPort, ca, verificationSignal);
    const row = await status(undefined, verificationSignal);
    requireFact(row.online === false && row.error_code === "HTTPS_DEVICE_UNREACHABLE",
      `Engine did not confirm the Runtime is offline (${row.online === true ? "online" : safeCode(row.error_code)})`);
  }
  async function stopAndVerifyOffline(cleanupSignal) {
    const stopped = await manage("stop", cleanupSignal);
    requireFact(sameReceipt(stopped) && stopped.stopped === true, "Missing explicit stop receipt");
    await verifyOffline(cleanupSignal ?? signal);
  }
  async function cleanupRuntime() {
    const deadline = AbortSignal.timeout(cleanupTimeout);
    for (;;) {
      try {
        await stopAndVerifyOffline(deadline);
        return;
      } catch (error) {
        if (deadline.aborted) throw new SmokeError("Cleanup deadline expired");
        const busy = error instanceof SmokeHttpError && [409, 503].includes(error.status)
          && ["HTTPS_START_BUSY", "SSH_DEVICE_INSTALL_IN_PROGRESS"].includes(error.code);
        const stopUnconfirmed = error instanceof SmokeHttpError && error.status === 502
          && error.code === "SSH_DEVICE_RUNTIME_STOP_FAILED";
        // An in-flight request may still hold the lock after losing its reply.
        // Retry with a new confirmation and require a stop receipt plus offline evidence.
        if (!busy && !stopUnconfirmed && !(error instanceof SmokeRpcError)) throw error;
        try { await delay(cleanupRetryDelay, undefined, { signal: deadline }); }
        catch (error) {
          if (deadline.aborted) throw new SmokeError("Cleanup deadline expired");
          throw error;
        }
      }
    }
  }
  const sameCatalogue = async before => {
    const after = await managedDevice();
    requireFact(JSON.stringify(after) === JSON.stringify(before), "Management changed the installed catalogue row");
  };

  try {
    const health = await api("/api/health");
    const me = await api("/api/auth/me");
    requireFact(health.ok === true && me.authEnabled === false && me.user?.userId === owner, "Expected the isolated product profile owner");
    const { connections } = await api("/api/engine-connections");
    requireFact(connections?.length === 1, "Expected a single isolated built-in Engine");
    [connection] = connections;
    requireFact(connection.kind === "builtin_local" && connection.state === "active" && connection.endpoint === engineUrl,
      "The product is not connected to the isolated Rust Engine");
    requireFact(!(await catalogue()).some(row => row.base_url === endpoint), "The guest HTTPS endpoint already exists in the product catalogue");
    await awaitOffline(httpsPort, undefined, signal);
    const installTarget = { connection_id: connection.connection_id, request_id: randomUUID() };
    const checked = await api("/api/devices/https-install/check-host", { ...installTarget, ssh, https_port: httpsPort,
      name: "Isolated Linux Rust Runtime", root_path: root }, { receipt: true });
    requireFact(checked.host === host && checked.port === ssh.port && checked.fingerprint === pin
      && typeof checked.confirmation_id === "string", "Install preflight did not match the independently verified guest pin");
    const installed = await api("/api/devices/https-install", { ...installTarget, confirmation_id: checked.confirmation_id, password },
      { timeout: 270_000, receipt: true });
    requireFact(installed.created === true && typeof installed.id === "string" && typeof installed.device_id === "string", "Missing installation receipt");
    ({ id, device_id: deviceId } = installed);
    const before = await managedDevice();
    requireFact(before.https_installed === true && before.type === "http" && before.enabled === true && before.base_url === endpoint
      && before.https_runtime_mode === "manual" && before.https_autostart === false && before.device_token_configured === true
      && before.config?.root_path === root && before.ssh_management?.host === host && before.ssh_management?.port === ssh.port
      && before.ssh_management?.username === ssh.username && typeof before.tls_ca_pem === "string", "Unexpected installed catalogue settings");
    ca = before.tls_ca_pem;
    await verifyOffline(signal);
    console.log("安装回执通过，Runtime 保持离线");

    try {
      const started = await manage("start");
      signal.throwIfAborted();
      requireFact(sameReceipt(started) && started.started === true, "Missing explicit start receipt");
    } catch (error) {
      if (maybeRunning && !signal.aborted) await reportStartFailure(ca);
      throw error;
    }
    const identity = await tlsIdentity(ca);
    const seen = await status();
    const { DEVICE_CONTRACT_DIGEST } = await import("@anywhere-x/device-protocol/v11");
    const { data: facts } = identity;
    requireFact(identity.status === 200 && facts?.device_id === deviceId && typeof facts.runtime_instance_id === "string" && facts.runtime_instance_id
      && facts.protocol_version === 11 && facts.contract_digest === DEVICE_CONTRACT_DIGEST, "The guest TLS Runtime reported an unexpected identity");
    requireFact(seen.online === true && seen.capabilities?.device_id === deviceId && seen.capabilities?.kind === "run"
      && seen.capabilities.runtime_instance_id === facts.runtime_instance_id && seen.capabilities.contract_digest === DEVICE_CONTRACT_DIGEST,
      "The Engine did not reach the same TLS Runtime instance");
    const files = await api("/api/files/list", { deviceId, path: root });
    requireFact(files.deviceId === deviceId && files.path === root && Array.isArray(files.entries), "Product could not list the guest data root");
    await sameCatalogue(before);
    console.log("显式启动通过，Engine 与产品验证了同一 TLS 实例");

    await stopAndVerifyOffline();
    maybeRunning = false;
    signal.throwIfAborted();
    await sameCatalogue(before);
    console.log("停止回执通过，Runtime 已离线，目录行保持不变");
  } finally {
    if (maybeRunning) {
      try { await cleanupRuntime(); }
      catch (error) {
        const reason = error instanceof SmokeError ? error.message : safeCode(error?.code ?? error?.name);
        console.error(`来宾 Runtime 退出清理未确认 (${reason})，请由来宾拥有者回收本次专用环境`);
      }
    }
  }
}

export async function withCoordinatorSignals(work) {
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort(new SmokeError("Acceptance run interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.on("disconnect", interrupt);
  try {
    if (process.connected) process.send("ssh-guest-coordinator-ready", () => {});
    return await work(interrupted.signal);
  } finally {
    process.off("disconnect", interrupt);
    if (process.connected) process.disconnect();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

export async function runInCoordinator(args) {
  const child = spawn(process.execPath, args, { detached: true, stdio: ["inherit", "inherit", "inherit", "ipc"] });
  let pendingSignal, ready = false;
  const forward = signal => {
    if (pendingSignal) return;
    pendingSignal = signal;
    if (ready) child.kill(signal);
  };
  child.on("message", message => {
    if (message !== "ssh-guest-coordinator-ready" || ready) return;
    ready = true;
    if (pendingSignal) child.kill(pendingSignal);
  });
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    const [code, childSignal] = await once(child, "close");
    const signal = pendingSignal ?? childSignal;
    if (signal === "SIGINT") return 130;
    if (signal === "SIGTERM") return 143;
    return code ?? 1;
  } finally {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
  }
}

async function run(fixture, signal) {
  let scratch, engine, backend, password;
  try {
    password = await readPassword(signal);
    scratch = await realpath(await mkdtemp(join(tmpdir(), "anywhere-rust-ssh-guest-")));
    const home = join(scratch, "home");
    await mkdir(home, { mode: 0o700 });
    const osEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key)));
    const env = { ...osEnv, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
      TMPDIR: scratch, TMP: scratch, TEMP: scratch, NO_PROXY: host, no_proxy: host, ANYWHERE_ENGINE_BIN: fixture.engine };
    // startEngine merges its caller's environment into the child. Isolate that caller here, in the standalone runner.
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, env);
    const { freeFixturePort } = requireFixture("../src/test-utils/free-fixture-port.ts");
    const { stopNodeBackend } = requireFixture("../test-fixtures/process-control.ts");
    const { startEngine } = await import("@anywhere-x/engine-runtime");
    const { generateKeyPair } = await import("@anywhere-x/engine-sdk");
    engine = await startEngine({ executablePath: fixture.engine, dataDir: join(scratch, "engine"), host, port: 0,
      config: { server: { deployment_mode: "single", local_devices: "deny", transport_key: generateKeyPair().privatePem,
        // The Engine opens projected Device credentials and seals them under this run's temporary keyring.
        master_keys: { active: "fixture", keys: [{ kid: "fixture", key: randomBytes(32).toString("base64") }] } },
        auth: { allow_product_registration: true },
        components: { store: { type: "sqlite" }, message_bus: { type: "in_process" } } } });
    const enginePort = loopbackPort(engine.baseUrl);
    const readyDeadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    for (;;) {
      const ready = await readJson({ port: enginePort, path: "/readyz", signal: readyDeadline });
      if (ready.status === 200 && ready.data.ok === true) break;
      requireFact(ready.status === 503 && ready.data.ok === false, "Unexpected real Rust Engine readiness response");
      await delay(100, undefined, { signal: readyDeadline });
    }
    signal.throwIfAborted();
    backend = await startBackend({ scratch, env, engineUrl: engine.baseUrl, archiveDirectory: fixture.directory, freeFixturePort, stopNodeBackend });
    signal.throwIfAborted();
    await exercise({ port: backend.port, fixture, password, signal, engineUrl: engine.baseUrl });
  } finally {
    password = undefined;
    try { await backend?.stop(); }
    finally {
      try {
        if (engine) {
          const result = await engine.stop();
          requireFact(result.how === "terminated" && result.code === 0, "Rust Engine did not exit cleanly");
        }
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    }
  }
}

async function main() {
  try {
    const args = process.argv.slice(2);
    const option = args[0];
    const coordinatorChild = option === "--coordinator" && process.platform !== "win32" && process.connected;
    requireFact(args.length <= 1 && (coordinatorChild || [undefined, "--help", "--check-inputs"].includes(option)),
      "See --help for supported options");
    if (option === "--help") console.log(usage);
    else if (option === "--check-inputs") {
      await inputs();
      console.log("本地输入和配对归档通过校验");
    } else if (process.platform !== "win32" && !coordinatorChild) {
      // The Engine inherits the coordinator's process group. A terminal Ctrl-C reaches only this entry point.
      process.exitCode = await runInCoordinator([...process.execArgv, import.meta.filename, "--coordinator"]);
    } else {
      await withCoordinatorSignals(async signal => {
        const fixture = await inputs();
        signal.throwIfAborted();
        await run(fixture, signal);
      });
    }
  } catch (error) {
    // Never print a request, response body, exception stack, or propagated SSH diagnostic.
    console.error(error instanceof SmokeError ? error.message : `验收失败 (${safeCode(error?.code)})`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
