import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { assertDeviceFacts, generateKeyPair, jwtAuth, AnywhereClient, registerProduct, sealValue } from "@anywhere-x/engine-sdk";
import { SseParser, connectSessionUpdates, observeSession } from "@anywhere-x/engine-sdk/browser";
import { startEngine } from "@anywhere-x/engine-runtime";
import Database from "better-sqlite3";
import { startMockModel } from "../test-fixtures/mock-model.mjs";
import { clusterFixtureDirectory, listenLoopback, readClusterProduct, startProductToolsWitness, startSmokeAuth,
  startSplitEngineProxy } from "../test-fixtures/rust-smoke-network.mjs";

const requireFixture = createRequire(import.meta.url);
const { stopNodeBackend } = requireFixture("../test-fixtures/process-control.ts");
const { loopbackTlsFixture, startRustFixtureEngine, startRustHttpDevice } = requireFixture("../test-fixtures/rust-backend.ts");
const { startRustResponsesFixture } = requireFixture("../test-fixtures/rust-responses.ts");
const { CURRENT_SCHEMA_VERSION } = requireFixture("../src/db/schema.ts");
const backendDir = resolve(import.meta.dirname, "..");
/** Playwright is a devDependency of `frontend` only; it is resolved from that package, never from an environment variable. */
const requireFrontend = createRequire(join(backendDir, "../frontend/package.json"));
const host = "127.0.0.1";
const owner = "rust-smoke-user";
const modelName = "rust-smoke-responses";
const scenario = "one-run-basic";
const prompt = "Hello from the product Rust smoke test.";
const answer = "Hello, how can I help you?";

/**
 * The engine and device this smoke run starts its fixture engines from.
 *
 * The product names no program through its environment and resolves its own pair, so this run
 * does the same: the engine through `@anywhere-x/engine`, the Device through `@anywhere-x/device`.
 * A run against another build, such as a frozen engine,
 * names that pair through the test-only `ANYWHERE_TEST_ENGINE_BIN` and
 * `ANYWHERE_TEST_DEVICE_BIN`, which are read here and nowhere else. They are a pair or neither.
 */
async function smokePair() {
  const engine = process.env.ANYWHERE_TEST_ENGINE_BIN?.trim(), device = process.env.ANYWHERE_TEST_DEVICE_BIN?.trim();
  if (!engine && !device) {
    const { engineExecutable } = await import("@anywhere-x/engine");
    const { deviceExecutable } = await import("@anywhere-x/device");
    return { engine: await engineExecutable(), device: await deviceExecutable() };
  }
  assert.ok(engine && device, "ANYWHERE_TEST_ENGINE_BIN and ANYWHERE_TEST_DEVICE_BIN name a pair: set both or neither");
  const pair = { engine: resolve(engine), device: resolve(device) };
  await access(pair.engine, constants.X_OK);
  await access(pair.device, constants.X_OK);
  return pair;
}

async function newSandbox(t, fixtureDirectory = tmpdir()) {
  const { engine: executablePath } = await smokePair();
  await access(executablePath, constants.X_OK);
  const root = await realpath(await mkdtemp(join(fixtureDirectory, "anywhere-rust-smoke-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, "profile"), home = join(root, "home"), config = join(root, "product.yaml");
  await mkdir(home);
  await writeFile(config, "{}\n", { mode: 0o600 });
  return { root, profile, home, config, executablePath };
}

async function availablePort() {
  const listener = createServer();
  // The product's PORT=0 falls back to its default. Reserve an ephemeral loopback port before spawning it.
  await new Promise((ready, reject) => {
    listener.once("error", reject);
    listener.listen(0, host, ready);
  });
  const { port } = listener.address();
  await new Promise((closed, reject) => listener.close(error => error ? reject(error) : closed()));
  return port;
}

async function beforeDeadline(work, ms, describe) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(describe())), ms);
    });
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Launch the real product backend in an isolated profile. It starts this machine's engine itself and
 * resolves it from the installed packages; the launch hands it no engine address, no program path and
 * no launch mode. `NODE_ENV=production` with `serveFrontend` also makes it serve the built frontend.
 */
async function buildBackendLaunch(sandbox, { profileOwner = owner, userInfoUrl, hookCallbackBase, serveFrontend = false } = {}) {
  const port = await availablePort();
  const launchId = randomUUID();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key)));
  Object.assign(env, {
    HOME: sandbox.home, USERPROFILE: sandbox.home, APPDATA: sandbox.home, LOCALAPPDATA: sandbox.home, XDG_CONFIG_HOME: sandbox.home,
    TMPDIR: sandbox.root, TMP: sandbox.root, TEMP: sandbox.root,
    HOST: host, PORT: String(port), NODE_ENV: serveFrontend ? "production" : "test",
    ANYWHERE_DEFAULT_USER_ID: profileOwner, ANYWHERE_GLOBAL_HOME: sandbox.home,
    ANYWHERE_PRODUCT_DATA_ROOT: sandbox.profile, ANYWHERE_PRODUCT_CONFIG: sandbox.config,
    ANYWHERE_DEV_LAUNCH_ID: launchId,
    ...(hookCallbackBase ? { ANYWHERE_HOOK_CALLBACK_BASE: hookCallbackBase } : {}),
    ...(userInfoUrl ? { ANYWHERE_AUTH_USER_INFO_URL: userInfoUrl, ANYWHERE_AUTH_SESSION_COOKIE_NAME: "Authorization" } : {}),
  });
  const child = spawn(process.execPath, ["--import", "tsx", join(backendDir, "src/index.ts")], {
    cwd: backendDir, env, detached: process.platform !== "win32", windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  return { child, port, launchId };
}

/** The backend is up and reports the engine it started: running, and not in need of a replacement. */
function assertBackendHealth(health) {
  assert.equal(health.ok, true);
  assert.equal(health.engine.state, "healthy");
  assert.equal(typeof health.engine.pid, "number");
}

async function startBackend(sandbox, options = {}) {
  const { child, port, launchId } = await buildBackendLaunch(sandbox, options);
  const closed = once(child, "close");
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  let lastPhase = "before bootstrap";
  const ready = new Promise((resolveReady, rejectReady) => {
    lines.on("line", line => {
      if (!line.startsWith("[startup] ")) return;
      let fact;
      try { fact = JSON.parse(line.slice("[startup] ".length)); }
      catch { rejectReady(new Error("Backend emitted an invalid startup fact")); return; }
      if (fact.phase !== "backend_ready") {
        lastPhase = `${fact.phase}/${fact.status}`;
        return;
      }
      if (fact.launch_id !== launchId || fact.pid !== child.pid || fact.host !== host || fact.port !== port) {
        rejectReady(new Error("Backend readiness did not match this launch"));
      } else if (fact.status === "completed") {
        resolveReady();
      }
    });
  });
  const stop = async () => {
    try {
      const code = await beforeDeadline(stopNodeBackend(child), 20_000, () => "Backend IPC shutdown timed out");
      assert.equal(code, 0, "backend must exit cleanly");
    } catch (error) {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
        await closed;
      }
      throw error;
    }
  };
  try {
    await beforeDeadline(Promise.race([ready, closed.then(([code, signal]) => {
      throw new Error(`Backend exited before readiness (${code ?? signal}), last startup phase ${lastPhase}`);
    })]), 45_000, () => `Backend readiness timed out, last startup phase ${lastPhase}`);
    return { baseUrl: `http://${host}:${port}`, stop };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null && child.pid) await stop();
    throw error;
  }
}

function assertLoopback(baseUrl) {
  const endpoint = new URL(baseUrl);
  assert.equal(endpoint.protocol, "http:");
  assert.equal(endpoint.hostname, host);
  assert.ok(Number(endpoint.port) > 0);
  return endpoint;
}

async function request(baseUrl, path, { body, headers, status = 200, code } = {}) {
  const init = body === undefined ? { headers } : {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  };
  const response = await fetch(`${baseUrl}${path}`, {
    ...init, redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  const route = path.split("?")[0];
  let result;
  try { result = await response.json(); }
  catch { throw new Error(`${route} did not return JSON (HTTP ${response.status})`); }
  assertNoCredential(result, body?.private_key_pem ?? body?.api_key ?? body?.configuration?.device_token);
  const hasCode = typeof result?.code === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(result.code);
  const declaredCode = hasCode ? result.code : "none";
  assert.equal(response.status, status, `${route} returned ${response.status} (code=${declaredCode})`);
  if (code) assert.equal(declaredCode, code);
  return result;
}

async function poll(description, signal, read) {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const result = await read();
    if (result !== undefined) return result;
    await delay(50, undefined, { signal });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function waitForEngine(baseUrl, signal) {
  assertLoopback(baseUrl);
  await poll("the Rust engine's /readyz", signal, async () => {
    const response = await fetch(`${baseUrl}/readyz`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    const readiness = await response.json();
    if (response.status === 503) {
      assert.equal(readiness.ok, false);
      return undefined;
    }
    assert.equal(response.status, 200);
    assert.equal(readiness.ok, true);
    return true;
  });
}

function assertNoCredential(value, secret) {
  const text = JSON.stringify(value);
  const echoesSecret = typeof secret === "string" && secret.length > 0 && text.includes(secret);
  assert.ok(!text.includes("PRIVATE KEY") && !text.includes("private_key_pem") && !echoesSecret,
    "an ordinary response must not contain credentials");
}

async function builtin(baseUrl) {
  assertBackendHealth(await request(baseUrl, "/api/health"));
  const me = await request(baseUrl, "/api/auth/me");
  assert.equal(me.authEnabled, false);
  assert.equal(me.user.userId, owner);
  const { connections } = await request(baseUrl, "/api/engine-connections");
  assert.equal(connections.length, 1);
  const [connection] = connections;
  assert.equal(connection.kind, "builtin_local");
  assert.equal(connection.state, "active");
  assert.equal(connection.credential_configured, true);
  assertLoopback(connection.endpoint);
  const health = await request(connection.endpoint, "/healthz");
  assert.equal(health.ok, true);
  assert.equal(health.store, "ok");
  const proof = await request(baseUrl, `/api/engine-connections/${connection.connection_id}/test`, {
    body: { expected_revision: connection.connection_revision },
  });
  assert.deepEqual(proof, {
    product_id: connection.product_id, product_auth_version: connection.product_auth_version,
    product_key_version: connection.product_key_version, engine_api_version: "1",
  });
  const discovery = await request(connection.endpoint, "/v1/transport-key");
  return { connection, proof, discovery };
}

async function assertLocalDeviceStatus(baseUrl, connection, engineFacts, usable) {
  const status = await request(baseUrl, "/api/devices/status", { body: { connection_id: connection.connection_id } });
  const expected = { ...engineFacts, state: usable ? "enabled" : "disabled", product_available: usable };
  assert.equal(status.engine_reachable, true);
  assert.deepEqual(status.local_devices, expected);
  const local = status.devices.find(device => device.device_id === "local");
  assert.ok(local, "the built-in Local device remains in the catalogue");
  assert.equal(local.type, "local");
  assert.equal(local.online, null);
  assert.deepEqual(local.local_capability, expected);
}

function watchMock(baseUrl, modelKey) {
  const port = Number(assertLoopback(baseUrl).port);
  const requests = [];
  const starts = channel("http.server.request.start");
  const observe = ({ request, response }) => {
    if (request.socket.localPort !== port) return;
    const call = { method: request.method, path: request.url, scenario: request.headers["x-mock-scenario"],
      correctKey: request.headers.authorization === `Bearer ${modelKey}`, chunks: [] };
    requests.push(call);
    request.on("data", chunk => call.chunks.push(chunk));
    response.once("finish", () => { call.status = response.statusCode; });
  };
  starts.subscribe(observe);
  return { requests, close: () => starts.unsubscribe(observe) };
}

// A chat request names a model and its thinking tier together or neither. The fixture model declares one
// tier, and every send names it.
const SMOKE_TIER = "low";

async function installModel(baseUrl, mockUrl, modelKey, headers) {
  const provider = await request(baseUrl, "/api/providers/create", { headers, body: {
    name: "Smoke model fixture", provider_type: "openai", base_url: mockUrl, api_key: modelKey,
  } });
  assert.ok(provider.created && provider.id);
  const model = await request(baseUrl, "/api/models/create", { headers, body: {
    provider_id: provider.id, model: modelName, api_format: "responses",
    definition: { extra_headers: { "x-mock-scenario": scenario }, thinking: { levels: [{ name: SMOKE_TIER }] } },
  } });
  assert.ok(model.created && model.id);
  return model.id;
}

async function createSession(baseUrl, connection, modelId, { headers, workspaces = {}, title = "Rust smoke" } = {}) {
  const session = await request(baseUrl, "/api/sessions/create", { headers, body: {
    ...workspaces, connection_id: connection.connection_id, window_id: "rust-smoke-window", selection_revision: "1",
    request_id: randomUUID(), title, model_id: modelId,
  } });
  assert.equal(session.status, "created");
  assert.equal(session.binding_state, "bound");
  assert.equal(session.connection_id, connection.connection_id);
  assert.equal(session.product_id, connection.product_id);
  assert.ok(session.id && session.agent_id && session.engine_session_id);
  return session;
}

const contextOf = (baseUrl, session, headers) => request(baseUrl, `/api/sessions/context_detail?${new URLSearchParams({
  session_id: session.id, agent_id: session.agent_id,
})}`, { headers });

function executionFacts(profile, session) {
  // Diagnostics only. Query the disposable SQLite file read-only and keep free-form reasons out of output.
  const db = new Database(join(profile, "engine", "engine.db"), { readonly: true, fileMustExist: true });
  try {
    const journal = db.prepare(`SELECT type, json_extract(content, '$.outcome') AS outcome,
      json_extract(content, '$.failure_kind') AS failure_kind,
      COALESCE(json_extract(content, '$.stop_reason.kind'),
        CASE WHEN json_type(content, '$.reason') IS NOT NULL THEN '[redacted]' END) AS reason
      FROM journal WHERE session_id = ? AND agent_id = ? ORDER BY seq LIMIT 12`)
      .all(session.engine_session_id, session.agent_id);
    const configShape = db.prepare(`SELECT status, step, last_outcome,
      json_type(config, '$.budget.max_steps') AS max_steps_type,
      json_extract(config, '$.model.provider') = 'openai-responses' AS responses_provider,
      json_extract(config, '$.model.extra_headers.x-mock-scenario') = ? AS correct_mock_scenario
      FROM view_agent WHERE session_id = ? AND agent_id = ?`)
      .get(scenario, session.engine_session_id, session.agent_id);
    return { journal, configShape };
  } finally {
    db.close();
  }
}

const inspectModelRequest = (requests, modelKey) => {
  assert.equal(requests.length, 1, "exactly one model request for the single run");
  const [{ method, path, status, scenario: observedScenario, correctKey, chunks }] = requests;
  assert.deepEqual({ method, path, status, observedScenario, correctKey }, {
    method: "POST", path: "/v1/responses", status: 200, observedScenario: scenario, correctKey: true,
  });
  const wire = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assertNoCredential(wire, modelKey);
  assert.equal(wire.model, modelName);
  assert.equal(wire.stream, true);
  assert.ok(wire.input.some(item => item.role === "user" && typeof item.content === "string" && item.content.includes(prompt)),
    "the Rust Responses request must include the product message");
};

test("embedded Rust preserves a product session and its built-in product identity across restart", { timeout: 190_000 }, async t => {
  const sandbox = await newSandbox(t);
  const mock = await startMockModel();
  const modelKey = `smoke-fixture-${randomUUID()}`;
  const observed = watchMock(mock.baseUrl, modelKey);
  let backend;
  try {
    backend = await startBackend(sandbox);
    const first = await builtin(backend.baseUrl);
    t.diagnostic("Local login, product health, Rust health and stored built-in identity proof passed");
    await waitForEngine(first.connection.endpoint, t.signal);
    const modelId = await installModel(backend.baseUrl, mock.baseUrl, modelKey);
    const session = await createSession(backend.baseUrl, first.connection, modelId);
    const messageId = randomUUID();
    const sent = await request(backend.baseUrl, "/api/sessions/chat", { body: {
      session_id: session.id, model_id: modelId, thinking: SMOKE_TIER, request_id: messageId, content: prompt,
    } });
    assert.equal(sent.status, "delivered");
    const readOpening = () => request(backend.baseUrl, "/api/sessions/timeline/read", {
      body: { session_id: session.id },
    });
    let lastPage;
    let terminal;
    let run;
    try {
      terminal = await poll("the product timeline's committed run", t.signal, async () => {
        const page = await readOpening();
        assertNoCredential(page, modelKey);
        lastPage = page;
        assert.ok(Array.isArray(page.items), "expected a product timeline page");
        return page.items.some(item => item.kind === "run" && item.outcome != null) ? page : undefined;
      });
      assert.equal(terminal.snapshot.session_id, session.id);
      assert.equal(terminal.snapshot.main_agent_id, session.agent_id);
      assert.ok(typeof terminal.observation_cursor === "string" && terminal.observation_cursor.length > 0);
      const runs = terminal.items.filter(item => item.kind === "run");
      assert.equal(runs.length, 1);
      [run] = runs;
      assert.ok(run?.run_id, "expected a stable run identity");
      assert.equal(run.outcome, "completed", `terminal reason=${run.stop_reason?.kind}`);
      assert.equal(run.stop_reason.kind, "model_completed");
    } catch (error) {
      const facts = { wake: sent.wake, modelRequests: observed.requests.length };
      if (Array.isArray(lastPage?.items)) {
        facts.timeline = lastPage.items.map(({ kind, outcome }) => ({ kind, outcome }));
      }
      try { Object.assign(facts, executionFacts(sandbox.profile, session)); }
      catch { facts.journal = "unavailable"; }
      try {
        const readiness = await request(first.connection.endpoint, "/readyz");
        facts.executionFailures = readiness.diagnostics.execution_failures;
      } catch { facts.executionFailures = "unavailable"; }
      t.diagnostic(JSON.stringify(facts));
      throw error;
    }
    assert.equal(run.trigger.request_id, messageId);
    assert.ok(Number.isFinite(run.ended_at));
    const replies = terminal.items.filter(item => item.kind === "assistant_message" && item.run_id === run.run_id);
    assert.deepEqual(replies.map(item => item.text), [answer]);
    const detail = await request(backend.baseUrl, "/api/sessions/timeline/read", {
      body: { session_id: session.id, run_id: run.run_id },
    });
    assertNoCredential(detail, modelKey);
    assert.equal(detail.run.run_id, run.run_id);
    assert.equal(detail.run.agent_id, session.agent_id);
    assert.equal(detail.run.outcome, "completed");
    assert.deepEqual(detail.items.filter(item => item.kind === "assistant_message").map(item => item.text), [answer]);
    assert.deepEqual(detail.run, run);
    assert.deepEqual(detail.items.filter(item => item.kind === "assistant_message"), replies);
    await request(backend.baseUrl, "/api/sessions/timeline/read", {
      body: { session_id: session.id, run_id: randomUUID() }, status: 400, code: "RUN_NOT_FOUND",
    });
    const context = await contextOf(backend.baseUrl, session);
    assertNoCredential(context, modelKey);
    assert.equal(context.session_id, session.id);
    assert.equal(context.agent_id, session.agent_id);
    assert.deepEqual(context.items.filter(item => item.role === "user" || item.role === "assistant")
      .map(item => [item.role, item.content]), [["user", prompt], ["assistant", answer]]);
    assert.equal(context.wire?.request.model, modelName, "ContextPanel reads the effective catalogue model");
    assert.ok(context.wire.cards.some(card => card.kind === "user" && card.preview.includes(prompt)));
    const distribution = context.wire.token_distribution;
    assert.deepEqual(distribution.parts.map(part => part.kind), [
      "system_prompt", "builtin_tools", "mcp_tools", "skills", "context",
    ]);
    const usage = terminal.snapshot.agents.find(agent => agent.agent_id === session.agent_id)?.context_usage;
    assert.ok(usage?.window > 0 && usage.used > 0, "the product can display the measured context percentage");
    assert.equal(usage.used, distribution.total_estimated);
    inspectModelRequest(observed.requests, modelKey);
    await backend.stop();
    backend = undefined;

    backend = await startBackend(sandbox);
    const second = await builtin(backend.baseUrl);
    await waitForEngine(second.connection.endpoint, t.signal);
    assert.equal(second.connection.connection_id, first.connection.connection_id);
    assert.deepEqual(second.proof, first.proof);
    assert.deepEqual(second.discovery, first.discovery);
    const metadata = await request(backend.baseUrl, `/api/sessions/metadata?${new URLSearchParams({ id: session.id })}`);
    assert.equal(metadata.item.id, session.id);
    assert.equal(metadata.item.connection_id, first.connection.connection_id);
    assert.equal(metadata.item.engine_session_id, session.engine_session_id);
    const restoredTimeline = await readOpening();
    const restoredContext = await contextOf(backend.baseUrl, session);
    assertNoCredential({ restoredTimeline, restoredContext }, modelKey);
    assert.deepEqual(restoredTimeline, terminal);
    assert.deepEqual(restoredContext, context);
    await backend.stop();
    backend = undefined;
    inspectModelRequest(observed.requests, modelKey);
  } finally {
    try { await backend?.stop(); }
    finally { observed.close(); await mock.close(); }
  }
});

if (process.env.ANYWHERE_SMOKE_PROCESS_BROWSER === "1") {
  test("real Rust Device settlement reaches the product process panel", { timeout: 90_000 }, async t => {
    await access(join(backendDir, "../frontend/dist/index.html"), constants.R_OK);
    const { chromium } = requireFrontend("playwright");
    const sandbox = await newSandbox(t);
    const backend = await startBackend(sandbox, { serveFrontend: true });
    let browser;
    try {
      const { baseUrl } = backend;
      const { connection } = await builtin(baseUrl);
      browser = await chromium.launch({ headless: true });
      const short = await measureProcessPanel(t, sandbox, baseUrl, connection, browser, 136);
      const long = await measureProcessPanel(t, sandbox, baseUrl, connection, browser, 1136);
      assert.deepEqual(long, short, "cold history must not change the two visible pages or the normalized settlement size");
    } finally {
      try { await browser?.close(); }
      finally { await backend.stop(); }
    }
  });
}

async function measureProcessPanel(t, sandbox, baseUrl, connection, browser, coldRows) {
  const processNote = "Wait for the product fixture";
  const gate = "release-background-process";
  let dispatched = false;
  const model = await startRustResponsesFixture(turn => {
    if (dispatched) return { text: "Fixture done" };
    assert.ok(turn.tools?.some(tool => tool.name === "Bash"), "product request did not declare Bash");
    dispatched = true;
    return { tool: {
      id: "real-product-process", name: "Bash",
      arguments: {
        intent: processNote, timeout_ms: 1000,
        command: `i=0; while [ ! -f ${gate} ] && [ "$i" -lt 500 ]; do /bin/sleep .05; i=$((i+1)); done; test -f ${gate} || exit 15; printf fixture-result`,
      },
    } };
  });
  let page;
  try {
    const modelId = await installModel(baseUrl, model.baseUrl, `process-fixture-${randomUUID()}`);
    const session = await createSession(baseUrl, connection, modelId, {
      title: "Real background process", workspaces: { standalone_device_id: "local" },
    });
    const [workspace] = session.workspaces;
    await matrixFile(workspace, join(sandbox.profile, "devices", "local"));
    seedColdProcessDirectory(sandbox.profile, session, coldRows);
    page = await browser.newPage();
    const sent = await request(baseUrl, "/api/sessions/chat", { body: {
      session_id: session.id, model_id: modelId, thinking: SMOKE_TIER, request_id: randomUUID(),
      content: "Run the isolated background process.", permission: { preset: "workspace_default" },
    } });
    assert.equal(sent.status, "delivered");
    const directoryPath = "/api/sessions/processes";
    const directory = options => request(baseUrl, directoryPath, { body: { session_id: session.id, ...options } });
    const running = await poll("the registered Rust Device process", t.signal, async () => {
      const opened = await directory();
      return opened.registered.entries.find(entry => entry.note === processNote && entry.state === "running");
    });
    assert.equal(running.agent_id, session.agent_id);
    assert.ok(running.active && running.registered && running.call_id && running.process_id);

    const updatesPath = "/api/sessions/processes/directory/updates";
    const isDirectoryRequest = (outgoing, path) => new URL(outgoing.url()).pathname === path
      && outgoing.method() === "POST" && outgoing.postDataJSON()?.session_id === session.id;
    const listResponse = page.waitForResponse(response => {
      const req = response.request();
      return isDirectoryRequest(req, directoryPath) && !req.postDataJSON().before && !req.postDataJSON().observation_cursor;
    });
    // The chat page subscribes on session load, even with the dock closed.
    const streamReady = page.waitForRequest(outgoing => isDirectoryRequest(outgoing, updatesPath));
    const streamResponse = page.waitForResponse(response => isDirectoryRequest(response.request(), updatesPath));
    const openStarted = performance.now();
    const [, openingResponse, subscription] = await Promise.all([
      page.goto(`${baseUrl}/#/chat/${session.id}`), listResponse, streamReady,
    ]);
    const opened = await readDirectoryResponse(openingResponse);
    await page.locator(".process-header").click();
    const cursor = subscription.postDataJSON().observation_cursor;
    assert.ok(typeof cursor === "string" && cursor.length > 0);
    const row = page.locator(".sd-panel-body.is-active .processes-row").filter({ hasText: processNote });
    await row.locator('.processes-state[data-state="running"]').waitFor({ state: "visible" });
    const openMs = performance.now() - openStarted;
    const panel = page.locator(".sd-panel-body.is-active");
    const rows = panel.locator(".processes-row");
    const older = panel.getByRole("button", { name: /加载更早的进程|Load older processes/i });
    const before = opened.body.history.before;
    assert.ok(before, "the first page must carry a history cursor");
    assert.equal(await rows.count(), 65);
    const pageStarted = performance.now();
    const [olderResponse] = await Promise.all([
      page.waitForResponse(response => {
        const req = response.request();
        return isDirectoryRequest(req, directoryPath) && req.postDataJSON().before === before;
      }),
      older.click(),
    ]);
    const next = await readDirectoryResponse(olderResponse);
    await rows.filter({ hasText: "Cold fixture process 1009" }).waitFor({ state: "visible" });
    const olderMs = performance.now() - pageStarted;
    assert.equal(await rows.count(), 129);
    assert.equal(await rows.filter({ hasText: "Cold fixture process 1008" }).count(), 0);
    assert.equal(opened.body.observation_cursor, cursor);
    assert.deepEqual(opened.body.registered.entries.map(entry => entry.call_id), [running.call_id]);
    const history = [opened.body.history, next.body.page].flatMap(({ entries, before: nextCursor }, index) => {
      assert.ok(nextCursor, "more than two history pages must be available");
      assert.equal(entries.length, 64);
      for (const [offset, entry] of entries.entries()) {
        assert.equal(entry.call_id, `cold-${1136 - index * 64 - offset}`);
        assert.equal(entry.state, "completed");
      }
      return entries;
    });

    const observation = new AbortController();
    const signal = AbortSignal.any([observation.signal, t.signal]);
    const upload = new FormData();
    upload.set("deviceId", workspace.device_id);
    upload.set("path", join(workspace.path, gate));
    upload.set("overwrite", "false");
    upload.set("file", new Blob(["release"]), gate);
    const settlement = watchProcessSettlement(baseUrl, updatesPath, session.id, cursor, running, signal);
    const started = performance.now();
    try {
      const [stream, receipt, measured, visibleMs] = await Promise.all([
        streamResponse,
        fetch(`${baseUrl}/api/files/upload`, { method: "POST", body: upload, signal, redirect: "error" }),
        settlement,
        row.locator('.processes-state[data-state="completed"]').waitFor({ state: "visible" })
          .then(() => performance.now() - started),
      ]);
      assert.equal(stream.request(), subscription);
      assert.equal(stream.status(), 200);
      assert.match(stream.headers()["content-type"] ?? "", /^text\/event-stream\b/);
      assert.equal(receipt.status, 200, "the selected Device must accept the gate file");
      assert.equal((await receipt.json()).size, Buffer.byteLength("release"));
      assert.equal(measured.entry.state, "completed");
      assert.equal(await row.getByRole("button", { name: /停止|Stop/i }).count(), 0);
      const ended = await directory({ observation_cursor: cursor });
      assert.deepEqual(ended, measured.data);
      t.diagnostic(`${coldRows} cold rows: product first page ${opened.bytes} B, navigate and open ${openMs.toFixed(2)} ms, next page ${next.bytes} B in ${olderMs.toFixed(2)} ms to visible, Device release to product SSE ${(measured.at - started).toFixed(2)} ms, visible completion ${visibleMs.toFixed(2)} ms, SSE data ${measured.bytes} B`);
      return { history, nextPageBytes: next.bytes, settlementBytes: comparableSettlementSize(measured.data) };
    } finally {
      observation.abort();
      await Promise.allSettled([settlement]);
    }
  } finally {
    try { await page?.close(); }
    finally { await model.close(); }
  }
}

function seedColdProcessDirectory(profile, session, count) {
  const db = new Database(join(profile, "engine", "engine.db"), { fileMustExist: true, timeout: 1000 });
  try {
    const result = db.prepare(`
      WITH RECURSIVE cold(i) AS (VALUES (?) UNION ALL SELECT i + 1 FROM cold WHERE i < 1136)
      INSERT INTO view_process_directory (product_id, session_id, agent_id, process_id, device_id, call_id,
          note, start_seq, registered_at, registered, outcome, rev)
      SELECT ?, ?, ?, 'fixture-cold', 'fixture-cold-device', printf('cold-%04d', i),
          printf('Cold fixture process %04d', i), 10000 + i, 1, 0, 'completed', 1 FROM cold
    `).run(1137 - count, session.product_id, session.engine_session_id, session.agent_id);
    assert.equal(result.changes, count);
  } finally { db.close(); }
}

async function readDirectoryResponse(response) {
  assert.equal(response.status(), 200);
  const raw = await response.body();
  return { body: JSON.parse(raw), bytes: raw.length };
}

function comparableSettlementSize(frame) {
  const [entry] = frame.entries;
  // Separate payload shape from run-specific identities and variable-width clock values.
  const stable = { ...entry, process_id: "process", call_id: "call", registered_at: 0,
    started_at: 0, finished_at: 0, duration_ms: 0 };
  return Buffer.byteLength(JSON.stringify({ ...frame, entries: [stable], observation_cursor: "cursor" }));
}

async function watchProcessSettlement(baseUrl, route, sessionId, cursor, running, signal) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: sessionId, observation_cursor: cursor }),
    signal, redirect: "error",
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream\b/);
  const parser = new SseParser((event, data) => ({ event, data: JSON.parse(data), bytes: Buffer.byteLength(data) }));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) assert.fail("the product directory stream ended before settlement");
      for (const { event, data, bytes } of parser.feed(decoder.decode(chunk.value, { stream: true }))) {
        assert.equal(event, "changes");
        const matches = data.entries.filter(entry => entry.agent_id === running.agent_id
          && entry.process_id === running.process_id && entry.call_id === running.call_id && entry.device === running.device);
        const entry = matches.find(row => !row.registered);
        if (entry) {
          assert.deepEqual(data.entries, [entry]);
          assert.ok(entry.revision > running.revision && !entry.active);
          assert.notEqual(data.observation_cursor, cursor);
          return { data, entry, at: performance.now(), bytes };
        }
      }
    }
  } finally {
    await reader.cancel();
  }
}

test("the product reports its own Local Runtime as bound and available on the engine it started", { timeout: 90_000 }, async t => {
  // The engine is the one the backend started, with the Local Runtime scope the product gives it. What is
  // verified is the product's own account of that Runtime, read over its API: reachable, enabled and,
  // on the macOS executor, bound and available. No host supplies an engine here.
  const sandbox = await newSandbox(t);
  let backend;
  try {
    backend = await startBackend(sandbox);
    const { connection } = await builtin(backend.baseUrl);
    // The backend's engine is on this machine, so the connection names a loopback address it did not invent.
    assert.equal(connection.kind, "builtin_local");
    // Only the macOS executor currently supports the descriptor-bound stat/read grant.
    const bound = process.platform === "darwin";
    await assertLocalDeviceStatus(backend.baseUrl, connection, { allowed: true, runtime_bound: bound, available: bound }, bound);
  } finally { await backend?.stop(); }
});

async function timeSmokePhase(t, phase, work) {
  const started = performance.now();
  try {
    return await work();
  } finally {
    t.diagnostic(`${phase} ${(performance.now() - started).toFixed(2)} ms`);
  }
}

test("the product rejects a wrong key and proves a stored connection against a separate Rust engine", { timeout: 130_000 }, async t => {
  // The backend starts its own engine. Beside it, the product can be told about another Engine through a
  // manual connection; what is verified here is that path: a wrong key is refused and never persisted, a
  // right one is proved without being stored by a test, and a stored connection is proved again.
  const sandbox = await newSandbox(t);
  const transport = generateKeyPair();
  const engineStarted = performance.now();
  const remote = await startEngine({
    executablePath: sandbox.executablePath, dataDir: join(sandbox.root, "remote-engine"), host, port: 0,
    config: {
      server: {
        deployment_mode: "single", local_devices: "deny", transport_key: transport.privatePem,
        master_keys: { active: "fixture", keys: [{ kid: "fixture", key: randomBytes(32).toString("base64") }] },
      },
      components: { store: { type: "sqlite" }, message_bus: { type: "in_process" } },
      auth: { allow_product_registration: true },
    },
  });
  let backend;
  try {
    await waitForEngine(remote.baseUrl, t.signal);
    t.diagnostic(`Engine startup and readiness ${(performance.now() - engineStarted).toFixed(2)} ms`);
    const registration = await registerProduct({ baseUrl: remote.baseUrl, name: "Rust remote smoke fixture" });
    backend = await timeSmokePhase(t, "Backend startup and readiness", () => startBackend(sandbox));
    const { baseUrl } = backend;
    // Only the connections an operator made by hand; the one to the backend's own engine is always there.
    const list = async () => (await request(baseUrl, "/api/engine-connections")).connections.filter(item => item.kind === "manual_remote");
    assertBackendHealth(await request(baseUrl, "/api/health"));
    assert.deepEqual(await list(), []);
    const candidate = {
      name: "Rust remote smoke", endpoint: remote.baseUrl,
      product_id: registration.product_id, private_key_pem: registration.private_key_pem,
    };
    const wrongKey = generateKeyPair().privatePem;
    const rejected = await request(baseUrl, "/api/engine-connections/test", {
      body: { ...candidate, private_key_pem: wrongKey }, status: 502, code: "UNAUTHORIZED",
    });
    assertNoCredential(rejected, wrongKey);
    const proof = await request(baseUrl, "/api/engine-connections/test", { body: candidate });
    assert.deepEqual(proof, {
      product_id: registration.product_id, product_auth_version: "1", product_key_version: "1", engine_api_version: "1",
    });
    assert.deepEqual(await list(), [], "a connection test cannot persist credentials");
    const connection = await timeSmokePhase(t, "Create remote connection", () => request(baseUrl, "/api/engine-connections", {
      body: { ...candidate, allow_configuration_snapshot: false },
    }));
    assert.equal(connection.kind, "manual_remote");
    assert.equal(connection.credential_configured, true);
    assert.equal(connection.configuration_sharing_allowed, false);
    assert.equal(connection.local_device_allowed, true);
    assert.deepEqual(await list(), [connection]);
    const stored = await request(baseUrl, `/api/engine-connections/${connection.connection_id}/test`, {
      body: { expected_revision: connection.connection_revision },
    });
    assert.deepEqual(await stored, proof);
    // The Engine has no own Local Runtime. The separate host grant expresses product eligibility.
    const engineLocal = { allowed: false, runtime_bound: false, available: false };
    await assertLocalDeviceStatus(baseUrl, connection, engineLocal, true);
    const revoked = await request(baseUrl, `/api/engine-connections/${connection.connection_id}/local-device`, {
      body: { expected_revision: connection.connection_revision, allow: false },
    });
    assert.equal(revoked.configuration_sharing_allowed, false);
    await assertLocalDeviceStatus(baseUrl, revoked, engineLocal, false);
    assertNoCredential({ proof, connection, stored }, registration.private_key_pem);
  } finally {
    try {
      if (backend) await timeSmokePhase(t, "Backend shutdown", () => backend.stop());
    } finally {
      assert.deepEqual(await timeSmokePhase(t, "Engine shutdown", () => remote.stop()), { how: "terminated", code: 0 });
    }
  }
});

test("product reads the historical tool list and redacted config from the ordinary journal through the real Rust engine", { timeout: 90_000 }, async t => {
  // The backend starts its own engine, and that engine's journal is the one read: historical rows are
  // written straight into its database while it runs, as rows left by an earlier run would be there.
  const sandbox = await newSandbox(t);
  const databasePath = join(sandbox.profile, "engine", "engine.db");
  let auth, backend;
  try {
    const aliceToken = randomUUID(), bobToken = randomUUID();
    const headers = { authorization: `Bearer ${aliceToken}` };
    auth = await startSmokeAuth(new Map([[`Authorization=${aliceToken}`, owner], [`Authorization=${bobToken}`, "other-manifest-user"]]));
    backend = await timeSmokePhase(t, "Backend startup and readiness", () => startBackend(sandbox, { userInfoUrl: auth.url }));
    // Authentication is on for this case, so the built-in connection is read as the signed-in owner.
    // `builtin` asserts the unauthenticated shape and does not apply here.
    const connection = (await request(backend.baseUrl, "/api/engine-connections", { headers })).connections[0];
    assert.equal(connection.kind, "builtin_local");
    const registration = { product_id: connection.product_id };
    const session = await createSession(backend.baseUrl, connection, "unused-fixture-model", { headers });
    const tool = {
      name: "fixture.ask", title: "<Historical tool>", description: "Fixture declaration", read_only: true,
      input_schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    };
    const privateValue = `fixture-private-${randomUUID()}`;
    const content = JSON.stringify({ mode: "initial", sources: [{ name: "fixture", kind: "mcp", status: "ok", detail: { opaque: privateValue }, tools: [
      { ...tool, annotations: { opaque: privateValue }, wire_name: "ask", operation: "call" },
    ] }] });
    // Seed historical facts in the disposable Engine fixture to exercise the product read path.
    const db = new Database(databasePath, { fileMustExist: true });
    const availableSeq = 100, largeSeq = 101;
    const configPrivateValue = `fixture-config-private-${randomUUID()}`;
    const inputContent = JSON.stringify({ kind: "user_message", source: "inbox", title: "Fixture input", wake: true,
      compaction_intent: false, into_model_input: true, messages: [{ role: "user", content: "hello" }],
      config: { model: { name: "fixture-model", api_key: { $secret: configPrivateValue } },
        mcps: [{ name: "search", transport: "stdio", command: "search", env: { TOKEN: configPrivateValue } }] } });
    try {
      const insert = db.prepare(`INSERT INTO journal(product_id,session_id,agent_id,seq,type,run_id,occurred_at,format_version,content,content_digest)
        VALUES (?,?,?,?,?,'historical-run',1,1,?,?)`);
      db.transaction(() => {
        for (const [seq, type, payload] of [[99, "input.received", inputContent], [availableSeq, "tools.resolved", content], [largeSeq, "tools.resolved", "界".repeat(350_000)]]) {
          insert.run(registration.product_id, session.engine_session_id, session.agent_id, seq, type, payload, createHash("sha256").update(payload).digest("hex").slice(0, 16));
        }
      })();
    } finally { db.close(); }

    // The ordinary journal read is the only carrier: no dedicated tool-manifest route exists any more. The dynamic
    // MCP list is the tools.resolved row itself (public declarations and input schema, nothing private), and the
    // request config is read from its own input.received row.
    const journal = (session_id = session.id, agent_id = session.agent_id, before_seq = largeSeq, options = {}) =>
      request(backend.baseUrl, `/api/sessions/event_journal?${new URLSearchParams({ session_id, agent_id, before_seq: String(before_seq) })}`, { headers, ...options });
    const page = await journal();
    const row = page.items.find(item => item.seq === availableSeq);
    assert.equal(row?.type, "tools.resolved");
    assert.equal(row.payload.mode, "initial");
    assert.deepEqual(row.payload.sources, [{ name: "fixture", kind: "mcp", status: "ok", tools: [tool] }]);
    const input = page.items.find(item => item.seq === 99);
    assert.equal(input?.type, "input.received");
    assert.equal(input.payload.config.model.name, "fixture-model");
    const configText = JSON.stringify(input.payload.config);
    assert.ok(!configText.includes(configPrivateValue), "the journal row must return the redacted config only");
    const oversized = (await journal(session.id, session.agent_id, largeSeq + 1)).items.find(item => item.seq === largeSeq);
    assert.equal(oversized?.type, "tools.resolved");
    assert.deepEqual(oversized.payload, { status: "too_large" });
    const wrongAgent = await journal(session.id, "other-agent", availableSeq + 1,
      { status: 400, code: "AGENT_NOT_FOUND" });
    const wrongOwner = await request(backend.baseUrl, `/api/sessions/event_journal?${new URLSearchParams({ session_id: session.id, agent_id: session.agent_id })}`,
      { headers: { authorization: `Bearer ${bobToken}` }, status: 404 });
    assertNoCredential({ page, wrongAgent, wrongOwner }, privateValue);
    assertNoCredential({ page }, configPrivateValue);
  } finally {
    try {
      if (backend) await timeSmokePhase(t, "Backend shutdown", () => backend.stop());
    } finally {
      // The backend stopped the engine it started; only the auth fixture is the script's own to close.
      if (auth) await timeSmokePhase(t, "Auth fixture shutdown", () => auth.close());
    }
  }
});

async function startMatrixHttpsDevice(directory) {
  await mkdir(directory, { mode: 0o700 });
  const root = join(directory, "files");
  await mkdir(root, { mode: 0o700 });
  const { ca, cert, key } = loopbackTlsFixture(directory);
  const token = `dc1_${randomBytes(32).toString("base64url")}`;
  const credentialPath = join(directory, "fixture-credential.digest");
  await writeFile(credentialPath, createHash("sha256").update(token).digest("hex"), { mode: 0o600, flag: "wx" });
  const deviceId = `matrix-device-${randomUUID()}`;
  const device = await startRustHttpDevice(directory, credentialPath, deviceId);
  try {
    const authorization = [];
    const server = createTlsServer({ cert, key }, (req, res) => {
      authorization.push({ path: req.url, authorized: Boolean(req.headers.authorization) });
      const upstream = httpRequest(device.address, { path: req.url, method: req.method, headers: req.headers, agent: false }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
      });
      req.on("error", () => upstream.destroy());
      res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
      req.pipe(upstream);
    });
    const tls = await listenLoopback(server);
    return { root, authorization, configuration: {
      format: "anywhere-device", version: 1, type: "http", name: "Remote HTTPS fixture", root_path: root,
      base_url: tls.origin.replace("http:", "https:"), tls_ca_pem: ca, device_token: token, runtime_device_id: deviceId,
    }, async close() { try { await tls.close(); } finally { await device.stop(); } } };
  } catch (error) {
    await device.stop();
    throw error;
  }
}

/** Read the real observation to ready and release it, leaving its persisted grant in place. */
async function observeMatrixLocal(baseUrl, connection, headers) {
  const abort = new AbortController();
  const response = await fetch(`${baseUrl}/api/engine-connections/device-host/selection`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ connection_id: connection.connection_id }),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]), redirect: "error",
  });
  const reader = response.body.getReader();
  try {
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^application\/x-ndjson/);
    let pending = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      assert.equal(done, false, "Local status stream stopped before the ready frame");
      pending += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!line) continue;
        const frame = JSON.parse(line);
        if (frame.state === "ready") { assert.deepEqual(frame, { state: "ready" }); return; }
        assert.equal(frame.state, "connecting", `Local status failed (${frame.code ?? "missing code"})`);
      }
    }
  } finally { abort.abort(); await reader.cancel().catch(() => {}); }
}

async function matrixFile(workspace, root) {
  assert.match(workspace.id, /^ws-[A-Za-z0-9_-]{12}$/);
  const directory = join(root, "workspaces", workspace.id);
  assert.equal(workspace.path, directory);
  assert.equal(await realpath(directory), directory);
  return join(directory, "matrix-proof.txt");
}

async function roundTripProductFile(baseUrl, headers, workspace, file, content) {
  const form = new FormData();
  form.set("deviceId", workspace.device_id);
  form.set("path", file);
  form.set("overwrite", "false");
  form.set("file", new Blob([content]), "matrix-proof.txt");
  const upload = await fetch(`${baseUrl}/api/files/upload`, { method: "POST", headers, body: form,
    redirect: "error", signal: AbortSignal.timeout(20_000) });
  const receipt = await upload.json();
  assert.equal(upload.status, 200, `Product upload failed (${receipt.code ?? "missing code"})`);
  assert.equal(receipt.size, Buffer.byteLength(content));
  assert.equal(receipt.content_hash, createHash("sha256").update(content).digest("hex"));
  assert.equal(await readFile(file, "utf8"), content);
  const query = new URLSearchParams({ deviceId: workspace.device_id, path: file });
  const read = await fetch(`${baseUrl}/api/files/get?${query}`, { headers,
    redirect: "error", signal: AbortSignal.timeout(20_000) });
  assert.equal(read.status, 200);
  assert.equal(await read.text(), content);
}

const readMatrixTimeline = (baseUrl, session, headers) => request(baseUrl, "/api/sessions/timeline/read", {
  headers, body: { session_id: session.id },
});

async function sendMatrixTurn(baseUrl, headers, session, modelId, label, signal, workspace = {}) {
  const id = randomUUID();
  const sent = await request(baseUrl, "/api/sessions/chat", { headers, body: {
    ...workspace, session_id: session.id, model_id: modelId, thinking: SMOKE_TIER, request_id: id, content: label,
  } });
  assert.equal(sent.status, "delivered");
  return poll(`committed run for ${label}`, signal, async () => {
    const page = await readMatrixTimeline(baseUrl, session, headers);
    const run = page.items.find(item => item.kind === "run" && item.trigger?.request_id === id);
    if (run?.outcome == null) return undefined;
    assert.equal(page.snapshot.session_id, session.id);
    assert.equal(page.snapshot.main_agent_id, session.agent_id);
    assert.equal(run.agent_id, session.agent_id);
    assert.equal(run.outcome, "completed", `${label}: ${run.stop_reason?.kind}`);
    assert.equal(run.stop_reason.kind, "model_completed");
    const inputs = page.items.filter(item => item.kind === "input" && item.request_id === id);
    assert.deepEqual(inputs.map(item => [item.run_id, item.input.kind, item.input.text]), [[run.run_id, "message", label]]);
    const replies = page.items.filter(item => item.kind === "assistant_message" && item.run_id === run.run_id);
    assert.deepEqual(replies.map(item => item.text), [answer]);
    return { page, run };
  });
}

function observeProductQuestion(baseUrl, headers, session, signal) {
  const stop = new AbortController();
  const observationSignal = AbortSignal.any([signal, stop.signal]);
  const state = { ready: false, observation: undefined, ended: false, failure: undefined };
  const done = (async () => {
    try {
      const source = {
        readOpening: () => readMatrixTimeline(baseUrl, session, headers),
        connect: cursor => connectSessionUpdates({
          url: path => `${baseUrl}${path}`,
          authHeaders: headers,
          fetchFn: (url, init) => fetch(url, { ...init, redirect: "error" }),
          parse: async response => {
            await response.body?.cancel();
            throw new Error(`Product question SSE returned HTTP ${response.status}`);
          },
        }, "/api/sessions/updates/subscribe", session.id, cursor, observationSignal),
      };
      for await (const observation of observeSession(source, session.id, observationSignal, () => { state.ready = true; })) {
        state.observation = observation;
      }
    } catch (error) {
      if (!observationSignal.aborted) state.failure = error;
    } finally { state.ended = true; }
  })();
  return { state, async close() { stop.abort(); await done; } };
}

async function fixedLocalQuestion(t, { baseUrl, headers, connection, registration, localShare, proxy, witness, callNode, replyNode }) {
  const question = { title: "Release destination", questions: [
    { id: "target", title: "Destination?", type: "single_select", options: ["staging", "production"] },
  ] };
  const callId = "fixed-local-product-question";
  const answerText = "staging";
  const completedText = "Product question finished.";
  const attempts = [];
  const model = await startRustResponsesFixture(turn => {
    const offered = turn.tools?.some(tool => tool.name === "anywhere-app__use") === true;
    const outputs = turn.input.filter(item => item.type === "function_call_output");
    attempts.push({ offered, outputs });
    if (attempts.length === 1 && offered && outputs.length === 0) {
      return { tool: { id: callId, name: "anywhere-app__use", arguments: question } };
    }
    return { text: completedText };
  });
  let stream;
  try {
    const api = (path, body) => request(baseUrl, path, { headers, body });
    const modelId = await installModel(baseUrl, model.baseUrl, `smoke-question-${randomUUID()}`, headers);
    const session = await createSession(baseUrl, connection, modelId, { headers, title: "Fixed Local question" });
    assert.notEqual(session.id, session.engine_session_id);
    const discovery = await request(proxy.origin, "/v1/transport-key");
    const engineAuth = jwtAuth(registration.private_key_pem, connection.product_id, {
      productAuthVersion: connection.product_auth_version, productKeyVersion: connection.product_key_version,
    });
    const client = new AnywhereClient({ baseUrl: proxy.origin, authorizationContextId: randomUUID(), auth: engineAuth });
    const deviceWith = credential => client.wsDevice({ id: "fixed-question-probe", path: localShare.root_path,
      device: { id: "local", type: "ws", root: localShare.root_path, endpoint: localShare.ws.endpoint,
        token: sealValue(credential, discovery.public_key_pem) } });
    const facts = await deviceWith(localShare.device_token).capabilities();
    assert.equal(facts.os, "darwin");
    assertDeviceFacts(facts);
    const offset = proxy.calls.length;
    proxy.watchQuestionSession(session.engine_session_id);
    stream = observeProductQuestion(baseUrl, headers, session, t.signal);
    const streamCheck = (description, predicate) => poll(description, t.signal, () => {
      if (stream.state.failure) throw stream.state.failure;
      assert.ok(!stream.state.ended, "product question SSE ended before the expected state");
      return predicate(stream.state.observation) || undefined;
    });
    await streamCheck("product question SSE ready", () => stream.state.ready);
    const callbacks = witness.watch();
    const requestId = randomUUID();
    const sent = await api("/api/sessions/chat", { session_id: session.id, model_id: modelId, thinking: SMOKE_TIER,
      request_id: requestId, content: "Ask where to release.", permission: { preset: "full_ask" },
      workspaces: [], active_workspace_id: "" });
    assert.equal(sent.status, "delivered");
    const callPort = Number(new URL(callNode).port);
    const message = proxy.calls.slice(offset).find(call => call.question?.requestId === requestId);
    assert.ok(message?.method === "POST" && message.node === callNode && message.peerPort === callPort && message.status === 200
      && message.sessionId === session.engine_session_id,
    "node B must accept the configured turn for the bound session");
    const config = message.question;
    assert.ok(config.transport === "http" && config.device === "local" && config.localType === "ws"
      && config.localEndpoint === localShare.ws.endpoint && config.emptyWorkspaces,
    "the question must select the authenticated hidden Local device");
    assert.ok(config.deviceSealed && config.callbackSealed, "both secrets must be sealed in their own config fields");
    const parkedUpdate = await streamCheck("committed product question", observation => {
      assert.ok(attempts.every(turn => turn.offered || turn.outputs.length > 0), "model never received the fixed product tool");
      return observation?.snapshot?.pending_blocks.some(item => item.call_id === callId) && observation;
    });
    const { pending_blocks: pending, agents } = parkedUpdate.snapshot;
    assert.equal(pending.length, 1);
    const [waiting] = pending;
    assert.equal(waiting.agent_id, session.agent_id);
    // The public snapshot carries the form only; the two engine-read fields (deadline_at, timeout_result)
    // stay on the engine's private row and never reach the product (engine SV-12 whitelist).
    assert.deepEqual(waiting.block, { kind: "question", payload: question });
    assert.equal(waiting.kind, "wait");
    // The product opens the question with a ten-minute deadline (engine TL-10); the engine publishes it.
    const deadlineLeft = waiting.deadline - Date.now() / 1000;
    assert.ok(Number.isFinite(deadlineLeft) && deadlineLeft > 9 * 60 && deadlineLeft < 10 * 60 + 30,
      `the question must carry a deadline about ten minutes out, got ${waiting.deadline}`);
    assert.ok(waiting.block_id && waiting.run_id);
    const parked = await readMatrixTimeline(baseUrl, session, headers);
    assert.equal(parked.snapshot.session_id, session.id);
    assert.equal(parked.snapshot.main_agent_id, session.agent_id);
    assert.deepEqual(parked.snapshot.pending_blocks, pending);
    const agent = agents.find(item => item.agent_id === session.agent_id);
    assert.equal(agent?.run_id, waiting.run_id);
    assert.equal(agent.suspended, true);
    assert.deepEqual(parked.snapshot.agents.find(item => item.agent_id === session.agent_id), agent);
    assert.equal(attempts.length, 1);
    assert.deepEqual(callbacks.events.map(item => item.method), ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    assert.ok(callbacks.events.every(item => item.deviceWireMarker && item.cookieFree && item.status >= 200 && item.status < 300),
      "the product MCP route must accept the Rust Device HTTP requests without a user cookie");
    assert.ok(callbacks.events.slice(1).every(item => item.version === "2025-06-18"));
    const last = callbacks.events.at(-1);
    assert.equal(last.name, "ask_user_question");
    assert.deepEqual([last.meta?.session_id, last.meta?.agent_id, last.meta?.run_id, last.meta?.call_id, last.meta?.workspace],
      [session.engine_session_id, session.agent_id, waiting.run_id, callId, null]);

    const confirm = (content, options = {}) => request(baseUrl, "/api/sessions/confirm", {
      headers, ...options, body: {
        session_id: session.id, block_id: waiting.block_id,
        response: { kind: "tool_result", outcome: "resolved", content },
      },
    });
    assert.deepEqual(await confirm(answerText), { status: "recorded", block_id: waiting.block_id });
    await confirm("second answer", { status: 400, code: "BLOCK_NOT_FOUND" });
    const finished = await streamCheck("product SSE completes the same Run and clears its question", observation =>
      observation?.snapshot?.activity === "idle" && observation.snapshot.pending_blocks.length === 0
      && [...observation.items.values()].some(item => item.kind === "run" && item.run_id === waiting.run_id
        && item.outcome === "completed") && observation);
    const opening = await readMatrixTimeline(baseUrl, session, headers);
    assert.equal(opening.observation_cursor, finished.cursor);
    assert.deepEqual(opening.snapshot.pending_blocks, []);
    const runs = opening.items.filter(item => item.kind === "run");
    assert.equal(runs.length, 1);
    const page = await api("/api/sessions/timeline/read", { session_id: session.id, run_id: waiting.run_id });
    const { run, items } = page;
    assert.deepEqual(run, runs[0]);
    assert.equal(run.run_id, waiting.run_id);
    assert.equal(run.agent_id, session.agent_id);
    assert.equal(run.outcome, "completed");
    assert.equal(run.trigger.request_id, requestId);
    const results = items.filter(item => item.kind === "tool.ended");
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result.run_id, waiting.run_id);
    assert.equal(result.call_id, callId);
    assert.equal(result.wait_request.block_id, waiting.block_id);
    assert.equal(result.wait_result.block_id, waiting.block_id);
    assert.equal(result.wait_result.outcome, "resolved");
    assert.equal(result.message.content, answerText);
    assert.deepEqual(items.filter(item => item.kind === "assistant_message").map(item => item.text), [completedText]);
    assert.equal(attempts.length, 2);
    const [output] = attempts[1].outputs;
    assert.equal(attempts[1].outputs.length, 1);
    assert.equal(output.call_id, callId);
    const envelope = /^<tool-result ended_at="(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|unknown)" duration_ms="(?:\d+(?:\.\d+)?|unknown)">([^]*?)<\/tool-result>$/.exec(output.output);
    assert.equal(envelope?.[1], answerText);
    assert.equal(callbacks.events.filter(item => item.method === "tools/call").length, 1);
    assert.deepEqual(proxy.calls.slice(offset).filter(call => call.path === "/sessions/updates/subscribe")
      .map(call => [call.method, call.peerPort, call.status, call.sessionId, call.hasObservationCursor]),
    [["POST", callPort, 200, session.engine_session_id, true]]);
    const replyPort = Number(new URL(replyNode).port);
    assert.deepEqual(proxy.calls.slice(offset).filter(call => call.path === "/sessions/blocks/respond")
      .map(call => [call.method, call.peerPort, call.status, call.sessionId, call.agentId, call.blockId]),
    [200, 400].map(status => ["POST", replyPort, status, session.engine_session_id, undefined, waiting.block_id]));

    const callback = callbacks.authorization;
    assert.ok(typeof callback === "string" && callback.startsWith("Bearer "), "the product route accepted a callback credential");
    const engineAuthorization = engineAuth().Authorization;
    const deviceAuthorization = `Bearer ${localShare.device_token}`;
    assert.equal(new Set([callback, engineAuthorization, deviceAuthorization]).size, 3);
    assertNoCredential(page, callback.slice("Bearer ".length));
    for (const authorization of [engineAuthorization, deviceAuthorization]) {
      const wrong = await fetch(`${baseUrl}/api/product-tools/mcp`, { method: "POST", redirect: "error",
        headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
          protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" },
        } }), signal: AbortSignal.timeout(5_000) });
      assert.equal(wrong.status, 401);
      await wrong.body?.cancel();
    }
    const wrongProduct = await fetch(`${callNode}/sessions/status/read`, { method: "POST", redirect: "error",
      headers: { authorization: callback, "content-type": "application/json" },
      body: JSON.stringify({ session_ids: [session.engine_session_id] }), signal: AbortSignal.timeout(5_000) });
    assert.equal(wrongProduct.status, 401);
    await wrongProduct.body?.cancel();
    const wrongDevice = await deviceWith(callback.slice("Bearer ".length)).files.stat(localShare.root_path)
      .then(() => "accepted", error => error.code);
    assert.equal(wrongDevice, "CREDENTIAL_INVALID");
    t.diagnostic("fixed Local question confirmed through C");
  } finally {
    try { await stream?.close(); }
    finally { await model.close(); }
  }
}

test("product routes four Engine and Device placements and preserves mixed workspace history", { timeout: 170_000 }, async t => {
  const wsNode = process.env.ANYWHERE_SMOKE_ENGINE_WS_NODE;
  const callNode = process.env.ANYWHERE_SMOKE_ENGINE_CALL_NODE;
  const replyNode = process.env.ANYWHERE_SMOKE_ENGINE_REPLY_NODE;
  const clusterFd = process.env.ANYWHERE_SMOKE_PRODUCT_CREDENTIAL_FD;
  const clusterRoot = process.env.ANYWHERE_SMOKE_FIXTURE_ROOT;
  const clusterInputs = [wsNode, callNode, clusterFd, clusterRoot];
  assert.ok(clusterInputs.every(value => !value) || clusterInputs.every(Boolean),
    "supply both cluster origins, the credential descriptor and fixture root for cross-node coverage");
  if (replyNode) {
    // The product resolves its own macOS Rust Device; the host names none. Only the platform is a precondition here.
    assert.ok(clusterInputs.every(Boolean) && process.platform === "darwin",
      "the cross-node fixed Local question requires macOS and all cluster fixture inputs");
  }
  const fixtureDirectory = clusterRoot ? await clusterFixtureDirectory(clusterRoot) : undefined;
  const sandbox = await newSandbox(t, fixtureDirectory);
  const sourceSandbox = await newSandbox(t, fixtureDirectory);
  const alice = "RUST_SMOKE_ALICE", bob = "RUST_SMOKE_BOB";
  const aliceToken = randomUUID(), bobToken = randomUUID();
  const aliceHeaders = { authorization: `Bearer ${aliceToken}` };
  const bobHeaders = { authorization: `Bearer ${bobToken}`, "X-User-Id": alice };
  let backend, source, remote, proxy, auth, httpsDevice, mock, witness;
  try {
    if (wsNode && callNode) proxy = await startSplitEngineProxy(wsNode, callNode, replyNode);
    else remote = await startRustFixtureEngine(sandbox.root);
    const remoteUrl = proxy?.origin ?? remote.baseUrl;
    const registration = proxy ? await readClusterProduct(clusterFd)
      : await registerProduct({ baseUrl: remoteUrl, name: "Synthetic smoke matrix" });
    auth = await startSmokeAuth(new Map([[`Authorization=${aliceToken}`, alice], [`Authorization=${bobToken}`, bob]]));
    if (replyNode) witness = await startProductToolsWitness();
    backend = await startBackend(sandbox, { profileOwner: alice, userInfoUrl: auth.url, hookCallbackBase: witness?.origin });
    witness?.attach(backend.baseUrl);
    source = await startBackend(sourceSandbox, remoteUrl, { profileOwner: "RUST_SMOKE_DEVICE_SOURCE" });
    // Sharing validates an existing device data root by doing a real listing.
    for (const profile of [sandbox.profile, sourceSandbox.profile]) {
      await mkdir(join(profile, "devices", "local"), { recursive: true, mode: 0o700 });
    }
    const { baseUrl } = backend;
    const api = (path, options = {}) => request(baseUrl, path, { headers: aliceHeaders, ...options });
    const candidate = { name: "Remote smoke matrix", endpoint: remoteUrl,
      product_id: registration.product_id, private_key_pem: registration.private_key_pem, allow_configuration_snapshot: true };
    const { connections } = await api("/api/engine-connections");
    assert.equal(connections.length, 1);
    const [builtinEngine] = connections;
    assert.equal(builtinEngine.kind, "builtin_local");
    await waitForEngine(builtinEngine.endpoint, t.signal);
    const remoteEngine = await api("/api/engine-connections", { body: candidate });
    assert.equal(remoteEngine.kind, "manual_remote");
    assert.equal(remoteEngine.local_device_allowed, true);
    assert.equal(remoteEngine.configuration_sharing_allowed, true);
    const sourceEngine = await request(source.baseUrl, "/api/engine-connections", { body: candidate });
    const shareLocal = (origin, connection, headers) => request(origin, "/api/devices/share/export-local", {
      headers, body: { connection_id: connection.connection_id },
    });
    const localShare = await shareLocal(baseUrl, remoteEngine, aliceHeaders);
    const remoteShare = await shareLocal(source.baseUrl, sourceEngine);
    assert.equal(localShare.type, "ws");
    assert.equal(remoteShare.type, "ws");
    assert.notEqual(localShare.ws.endpoint, remoteShare.ws.endpoint);
    assert.equal(localShare.root_path, join(sandbox.profile, "devices", "local"));
    assert.equal(remoteShare.root_path, join(sourceSandbox.profile, "devices", "local"));
    const physicalSockets = proxy?.upgrades.filter(upgrade => upgrade.status === 101 && !upgrade.socket.destroyed);
    if (proxy) assert.equal(physicalSockets.length, 2, "each product host must attach one live channel to node A");
    await observeMatrixLocal(baseUrl, remoteEngine, aliceHeaders);
    assert.equal((await shareLocal(baseUrl, remoteEngine, aliceHeaders)).ws.endpoint, localShare.ws.endpoint);

    httpsDevice = await startMatrixHttpsDevice(join(sandbox.root, "remote-https"));
    const importDevice = (connection, configuration) => api("/api/devices/share/import", { body: {
      connection_id: connection.connection_id, expected_connection_revision: connection.connection_revision,
      request_id: randomUUID(), configuration,
    } });
    const httpsEntry = await importDevice(builtinEngine, httpsDevice.configuration);
    assert.equal(httpsEntry.created, true);
    assert.deepEqual(httpsDevice.authorization[0], { path: "/v1/device/identity", authorized: false });
    const wsEntry = await importDevice(remoteEngine, remoteShare);
    assert.equal(wsEntry.created, true);
    mock = await startMockModel();
    const modelId = await installModel(baseUrl, mock.baseUrl, `smoke-fixture-${randomUUID()}`, aliceHeaders);
    const create = (connection, label, workspaces) => createSession(baseUrl, connection, modelId, { headers: aliceHeaders, title: label, workspaces });
    const send = (session, label, workspace) => sendMatrixTurn(baseUrl, aliceHeaders, session, modelId, label, t.signal, workspace);
    const cells = [
      { engine: builtinEngine, device: "local", type: "local", root: localShare.root_path, label: "built-in Engine with Local" },
      { engine: builtinEngine, device: httpsEntry.device_id, type: "http", root: httpsDevice.root, label: "built-in Engine with remote HTTPS" },
      { engine: remoteEngine, device: "local", type: "local", root: localShare.root_path, label: "remote Engine with Local over WS" },
      { engine: remoteEngine, device: wsEntry.device_id, type: "ws", root: remoteShare.root_path, label: "remote Engine with remote WS" },
    ];
    const remoteWorkspaces = [];
    for (const cell of cells) {
      const session = await create(cell.engine, cell.label, { standalone_device_id: cell.device });
      assert.equal(session.workspaces.length, 1);
      const [workspace] = session.workspaces;
      assert.equal(workspace.device_id, cell.device);
      assert.equal(workspace.type, cell.type);
      assert.equal(workspace.id, session.active_workspace_id);
      const file = await matrixFile(workspace, cell.root);
      if (cell.engine === remoteEngine && cell.type === "local") {
        // The general product file route is direct for Local. Exercise the actual reverse channel here.
        const discovery = await request(remoteUrl, "/v1/transport-key");
        const ws = new AnywhereClient({ baseUrl: remoteUrl, authorizationContextId: randomUUID(),
          auth: jwtAuth(registration.private_key_pem, remoteEngine.product_id, {
            productKeyVersion: remoteEngine.product_key_version, productAuthVersion: remoteEngine.product_auth_version,
          }) }).wsDevice({ id: workspace.id, path: workspace.path, device: { id: "local", type: "ws", root: cell.root,
          endpoint: localShare.ws.endpoint, token: sealValue(localShare.device_token, discovery.public_key_pem),
        } });
        const facts = await ws.capabilities();
        assertDeviceFacts(facts);
        const bytes = Buffer.from(cell.label);
        const written = await ws.files.write(file, bytes, { createNew: true });
        assert.equal(written.size, bytes.length);
        assert.equal(await readFile(file, "utf8"), cell.label);
        assert.equal(Buffer.from((await ws.files.read(file)).bytes).toString("utf8"), cell.label);
      } else {
        await roundTripProductFile(baseUrl, aliceHeaders, workspace, file, cell.label);
      }
      if (cell.engine === remoteEngine) remoteWorkspaces.push(workspace);
      await send(session, cell.label);
      t.diagnostic(`${cell.label}: real configuration, committed turn and file write/read passed`);
    }
    assert.equal(httpsDevice.authorization.some(({ path, authorized }) => path === "/v1/device" && authorized), true);

    // SW-03 / SW-05: the source belongs to the product host. The target is a
    // separate HTTPS Device, with or without Local selected as a workspace.
    const skill = "matrix-local-guide";
    const directory = join(sandbox.profile, "skills", skill);
    await mkdir(directory, { recursive: true });
    const marker = `Remote skill body ${randomUUID()}`;
    const body = `---\nname: ${skill}\ndescription: Matrix guide\n---\n${marker}`;
    await writeFile(join(directory, "SKILL.md"), body);
    const target = { id: "remote-project", device_id: httpsEntry.device_id, path: join(httpsDevice.root, "project") };
    await mkdir(target.path);
    const outputs = [];
    const skillModel = await startRustResponsesFixture(turn => {
      const output = turn.input.find(item => item.type === "function_call_output" && item.call_id === "load-guide");
      if (!output) return { tool: { id: "load-guide", name: "Skill", arguments: { skill, device_id: target.device_id } } };
      outputs.push(String(output.output));
      return { text: answer };
    });
    try {
      const skillModelId = await installModel(baseUrl, skillModel.baseUrl, `smoke-skill-${randomUUID()}`, aliceHeaders);
      for (const [label, list] of [
        ["Remote workspace", [target]],
        ["Overlapping workspace", [remoteWorkspaces[0], { ...target, path: httpsDevice.root }]],
        ["Mixed workspaces", [remoteWorkspaces[0], target]],
      ]) {
        const setup = { workspaces: list, active_workspace_id: target.id };
        const session = await create(remoteEngine, label, setup);
        await sendMatrixTurn(baseUrl, aliceHeaders, session, skillModelId, label, t.signal, setup);
      }
      assert.equal(outputs.length, 3);
      for (const output of outputs) assert.ok(output.includes(marker), "Skill must return the local guide body");
      assert.equal(await readFile(join(httpsDevice.root, "assets", "skills", skill, "v-default", "SKILL.md"), "utf8"), body);
    } finally { await skillModel.close(); }

    const project = await api("/api/projects", { body: { title: "Mixed device project", workspaces: remoteWorkspaces } });
    const setup = { workspaces: remoteWorkspaces, active_workspace_id: remoteWorkspaces[0].id };
    const mixed = await create(remoteEngine, "Mixed device history", { project_id: project.id, ...setup });
    assert.deepEqual(mixed.workspaces, remoteWorkspaces);
    const first = await send(mixed, "Mixed workspace using Local", setup);
    const metadata = id => `/api/sessions/metadata?${new URLSearchParams({ id })}`;
    const selected = await api(`/api/engine-connections/${builtinEngine.connection_id}/select`, {
      body: { expected_revision: builtinEngine.connection_revision },
    });
    await create(selected, "Subsequent built-in Engine session", { standalone_device_id: "local" });
    const restore = (await api(metadata(mixed.id))).item;
    assert.equal(restore.connection_id, remoteEngine.connection_id);
    assert.equal(restore.product_id, remoteEngine.product_id);
    assert.equal(restore.engine_session_id, mixed.engine_session_id);
    assert.equal(restore.project_id, project.id);
    assert.deepEqual(await readMatrixTimeline(baseUrl, mixed, aliceHeaders), first.page);
    const next = await send(mixed, "Mixed history continuing on remote WS", { ...setup, active_workspace_id: remoteWorkspaces[1].id });
    assert.notEqual(next.run.run_id, first.run.run_id);
    assert.notEqual(next.run.trigger.request_id, first.run.trigger.request_id);
    const runs = next.page.items.filter(item => item.kind === "run");
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.find(run => run.run_id === first.run.run_id), first.run);
    const previousItems = first.page.items.filter(item => item.run_id === first.run.run_id);
    assert.deepEqual(next.page.items.filter(item => item.run_id === first.run.run_id), previousItems);
    const restoredAgain = (await api(metadata(mixed.id))).item;
    assert.equal(restoredAgain.connection_id, remoteEngine.connection_id);
    assert.equal(restoredAgain.active_workspace_id, remoteWorkspaces[1].id);
    assert.deepEqual(restoredAgain.workspaces, remoteWorkspaces);
    const context = await contextOf(baseUrl, mixed, aliceHeaders);
    assert.deepEqual(context.items.filter(item => item.role === "user").map(item => item.content),
      ["Mixed workspace using Local", "Mixed history continuing on remote WS"]);

    const catalogue = await api(`/api/projects?connection_id=${builtinEngine.connection_id}`);
    assert.deepEqual(catalogue.items.map(item => item.id), [project.id]);
    const { items } = await api("/api/sessions");
    assert.ok(items.some(item => item.connection_id === builtinEngine.connection_id));
    assert.ok(items.some(item => item.connection_id === remoteEngine.connection_id));
    const asBob = (path, options = {}) => api(path, { headers: bobHeaders, ...options });
    assert.deepEqual(await asBob("/api/projects"), { items: [] });
    assert.deepEqual((await asBob("/api/sessions")).items, []);
    assert.equal((await asBob("/api/engine-connections")).connections.some(item => item.connection_id === remoteEngine.connection_id), false);
    await asBob(metadata(mixed.id), { status: 404, code: "SESSION_NOT_FOUND" });
    await asBob("/api/sessions/timeline/read", { status: 404, code: "SESSION_NOT_FOUND", body: { session_id: mixed.id } });
    await asBob("/api/files/list", { status: 400, code: "DEVICE_NOT_AVAILABLE", body: { deviceId: wsEntry.device_id, path: remoteShare.root_path } });
    await asBob(`/api/engine-connections/${remoteEngine.connection_id}/local-device`, { status: 404, code: "ENGINE_CONNECTION_NOT_FOUND",
      body: { expected_revision: remoteEngine.connection_revision, allow: false } });
    assert.equal((await shareLocal(baseUrl, remoteEngine, aliceHeaders)).ws.endpoint, localShare.ws.endpoint);
    if (replyNode) await fixedLocalQuestion(t, { baseUrl, headers: aliceHeaders, connection: remoteEngine, registration,
      localShare, proxy, witness, callNode, replyNode });
    if (proxy) {
      const wsAddress = new URL(wsNode);
      const callAddress = new URL(callNode);
      assert.ok(physicalSockets.every(upgrade => !upgrade.socket.destroyed && upgrade.node === wsAddress.origin
        && upgrade.peerPort === Number(wsAddress.port)), "both original WS sockets must still be connected to A");
      assert.equal(proxy.upgrades.filter(upgrade => upgrade.status === 101).length, 2, "closing an observer must not replace the live channel");
      for (const route of ["/v1/devices/files/write", "/v1/devices/files/read"]) {
        assert.ok(proxy.calls.filter(call => call.path === route && call.method === "POST" && call.node === callAddress.origin
          && call.peerPort === Number(callAddress.port) && call.status === 200).length >= 2, `node B must serve ${route} for both WS devices`);
      }
      t.diagnostic("Cross-node: both physical WS channels stayed on A, both devices completed file write/read through B");
    }
  } finally {
    try { await Promise.all([backend?.stop(), source?.stop()]); }
    finally {
      try { await Promise.all([proxy?.close(), auth?.close(), httpsDevice?.close(), mock?.close(), witness?.close()]); }
      finally { if (remote) assert.deepEqual(await remote.stop(), { how: "terminated", code: 0 }); }
    }
  }
});

async function runRejectedBackendStartup(sandbox, options = {}) {
  const { child, port, launchId } = await buildBackendLaunch(sandbox, options);
  const closed = once(child, "close");
  const stdoutFacts = [];
  const stderrFacts = [];
  const stderrLines = [];
  const invalidFacts = [];
  let settled = false;
  let unexpectedReady;
  const readyReject = new Promise((_, reject) => { unexpectedReady = reject; });
  const collect = (stream, facts, rawLines) => {
    const rl = createInterface({ input: stream });
    rl.on("line", line => {
      if (rawLines) rawLines.push(line);
      if (!line.startsWith("[startup] ")) return;
      try {
        const fact = JSON.parse(line.slice("[startup] ".length));
        facts.push(fact);
        if (!settled && fact.phase === "backend_ready" && fact.status === "completed") {
          settled = true;
          unexpectedReady(new Error("Backend unexpectedly reached backend_ready/completed for an unsupported database"));
        }
      } catch {
        invalidFacts.push(line);
      }
    });
    return once(rl, "close");
  };
  const stdoutDone = collect(child.stdout, stdoutFacts);
  const stderrDone = collect(child.stderr, stderrFacts, stderrLines);
  try {
    const [code, signal] = await beforeDeadline(
      Promise.race([closed, readyReject]),
      45_000,
      () => "Rejected backend startup did not exit before deadline",
    );
    settled = true;
    await Promise.all([stdoutDone, stderrDone]);
    assert.deepEqual(invalidFacts, [], "backend emitted an invalid [startup] JSON fact");
    return { code, signal, pid: child.pid, port, launchId, stdoutFacts, stderrFacts, stderrText: stderrLines.join("\n") };
  } catch (error) {
    settled = true;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        await beforeDeadline(stopNodeBackend(child), 10_000, () => "Backend IPC shutdown timed out");
      } catch {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
        await closed;
      }
    }
    throw error;
  }
}

function seedSyntheticHistoricalDb(dbPath, version) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE synthetic_legacy_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE synthetic_legacy_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL
      );
    `);
    db.prepare("INSERT INTO synthetic_legacy_settings (key, value) VALUES (?, ?)")
      .run(`synthetic.v${version}.marker`, `historical-v${version}-payload`);
    db.prepare("INSERT INTO synthetic_legacy_sessions (id, title) VALUES (?, ?)")
      .run(`synthetic-v${version}-session`, `Synthetic historical v${version} session`);
    if (version === 2) {
      db.exec(`
        CREATE TABLE synthetic_legacy_events (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL
        );
      `);
      db.prepare("INSERT INTO synthetic_legacy_events (id, kind) VALUES (?, ?)")
        .run("synthetic-v2-event", "historical-v2-record");
    }
    db.pragma(`user_version = ${version}`);
    return db.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name",
    ).all();
  } finally {
    db.close();
  }
}

for (const version of [0, 1, 2, 4]) {
  test(`Rust product startup rejects historical v${version} database without altering bytes or permissions`, { timeout: 130_000 }, async t => {
    const sandbox = await newSandbox(t);
    const dbPath = join(sandbox.profile, "product.db");
    await mkdir(sandbox.profile, { recursive: true });
    const beforeSchema = seedSyntheticHistoricalDb(dbPath, version);
    const posix = process.platform !== "win32";
    if (posix) {
      await chmod(sandbox.profile, 0o755);
      await chmod(dbPath, 0o644);
    }
    assert.deepEqual((await readdir(sandbox.profile)).sort(), ["product.db"]);
    const beforeBytes = await readFile(dbPath);
    const beforeHash = createHash("sha256").update(beforeBytes).digest("hex");
    const beforeDirMode = posix ? (await stat(sandbox.profile)).mode & 0o777 : undefined;
    const beforeDbMode = posix ? (await stat(dbPath)).mode & 0o777 : undefined;
    if (posix) {
      assert.equal(beforeDirMode, 0o755);
      assert.equal(beforeDbMode, 0o644);
    }

    const rejected = await runRejectedBackendStartup(sandbox);
    assert.equal(rejected.signal, null);
    assert.equal(rejected.code, 1, `formal startup must reject historical v${version} database with exit code 1`);
    assert.deepEqual(
      rejected.stdoutFacts.map(({ phase, status }) => [phase, status]),
      [["product_database", "started"], ["product_database", "failed"]],
      "startup must halt at product_database before materializing resources or starting the embedded engine",
    );
    assert.equal(typeof rejected.stdoutFacts[1].duration_ms, "number");
    assert.deepEqual(rejected.stderrFacts, [{
      phase: "backend_ready", status: "failed", launch_id: rejected.launchId,
      pid: rejected.pid, host, port: rejected.port,
    }]);
    if (version === CURRENT_SCHEMA_VERSION) {
      assert.ok(rejected.stderrText.includes("Product database schema does not match the current baseline"));
    } else {
      assert.ok(
        rejected.stderrText.includes(`Unsupported product database schema version ${version}.`),
        `stderr must report unsupported schema version ${version}`,
      );
      assert.ok(
        rejected.stderrText.includes("This build has no upgrade path for it; move the file away and let Anywhere create a fresh database."),
        "stderr must report that this build has no upgrade path and instruct moving the file away",
      );
    }

    assert.deepEqual((await readdir(sandbox.profile)).sort(), ["product.db"],
      "rejected startup must not create WAL, SHM, backups, engine, or resource files");
    assert.deepEqual(await readdir(sandbox.home), [], "isolated startup must not touch virtual home");
    const afterBytes = await readFile(dbPath);
    assert.equal(createHash("sha256").update(afterBytes).digest("hex"), beforeHash);
    assert.ok(afterBytes.equals(beforeBytes), "rejected historical database bytes must remain untouched");
    if (posix) {
      assert.equal((await stat(dbPath)).mode & 0o777, beforeDbMode, "rejected database permissions must remain untouched");
      assert.equal((await stat(sandbox.profile)).mode & 0o777, beforeDirMode, "profile directory permissions must remain untouched");
    }

    const verify = new Database(dbPath);
    try {
      assert.equal(verify.pragma("user_version", { simple: true }), version);
      assert.equal(verify.pragma("journal_mode", { simple: true }), "delete");
      assert.deepEqual(
        verify.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all(),
        beforeSchema,
      );
      assert.deepEqual(
        verify.prepare("SELECT key, value FROM synthetic_legacy_settings").all(),
        [{ key: `synthetic.v${version}.marker`, value: `historical-v${version}-payload` }],
      );
      assert.deepEqual(
        verify.prepare("SELECT id, title FROM synthetic_legacy_sessions").all(),
        [{ id: `synthetic-v${version}-session`, title: `Synthetic historical v${version} session` }],
      );
      if (version === 2) {
        assert.deepEqual(
          verify.prepare("SELECT id, kind FROM synthetic_legacy_events").all(),
          [{ id: "synthetic-v2-event", kind: "historical-v2-record" }],
        );
      }
      // Confirm failed initialization released all SQLite transaction locks.
      verify.exec("BEGIN EXCLUSIVE; ROLLBACK");
    } finally {
      verify.close();
    }

    // Positive control: moving the old file aside lets formal startup initialize a fresh v1 baseline
    // with hardened permissions while the moved historical file stays untouched.
    const archivedDb = join(sandbox.root, `moved-v${version}.db`);
    await rename(dbPath, archivedDb);
    let backend;
    try {
      backend = await startBackend(sandbox);
      await builtin(backend.baseUrl);
      if (posix) {
        assert.equal((await stat(sandbox.profile)).mode & 0o777, 0o700, "fresh v1 startup must harden profile directory");
        assert.equal((await stat(dbPath)).mode & 0o777, 0o600, "fresh v1 startup must harden product.db");
      }
      await backend.stop();
      backend = undefined;
    } finally {
      await backend?.stop();
    }

    const fresh = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(CURRENT_SCHEMA_VERSION, 1);
      assert.equal(fresh.pragma("user_version", { simple: true }), CURRENT_SCHEMA_VERSION);
      assert.equal(
        fresh.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'synthetic_legacy_settings'").get(),
        undefined,
      );
    } finally {
      fresh.close();
    }
    const archivedBytes = await readFile(archivedDb);
    assert.equal(createHash("sha256").update(archivedBytes).digest("hex"), beforeHash);
    assert.ok(archivedBytes.equals(beforeBytes));
    if (posix) {
      assert.equal((await stat(archivedDb)).mode & 0o777, beforeDbMode);
    }
    t.diagnostic(`synthetic v${version} database rejected at product_database with bytes and permissions preserved; fresh v${CURRENT_SCHEMA_VERSION} startup succeeded after moving it aside`);
  });
}
