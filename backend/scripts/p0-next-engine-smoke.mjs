// 在同一套冻结 Engine 和 SDK 产物上验证两条链路。
// A 覆盖真实产品 HTTP 的创建、发送、首屏、SSE、状态、答复和归档。
// B 通过 SDK 直连，核对创建、首屏、提交、SSE、终态和读取。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { generateKeyPair, jwtAuth, AnywhereClient, observationCursor, probeProductIdentity, registerProduct, sealValue } from "@anywhere-x/engine-sdk";
import { connectSessionUpdates, observeSession } from "@anywhere-x/engine-sdk/browser";
import { startEngine } from "@anywhere-x/engine-runtime";
import { startMockModel } from "../test-fixtures/mock-model.mjs";

const requireFixture = createRequire(import.meta.url);
const { stopNodeBackend } = requireFixture("../test-fixtures/process-control.ts");
const backendDir = resolve(import.meta.dirname, "..");
const host = "127.0.0.1";
const owner = "p0-next-smoke-user";
const scenario = "one-run-basic";
const prompt = "Hello from the P0 next-generation smoke.";
const answer = "Hello, how can I help you?";
const sha256File = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");

/**
 * The engine and device this smoke run exercises.
 *
 * This script exists to run the product against one frozen build, so the run names that pair itself
 * through the test-only `ANYWHERE_TEST_ENGINE_BIN` and `ANYWHERE_TEST_DEVICE_BIN`. They belong to the
 * same family the harness's tests read and are read here and nowhere else: the product never sees
 * them, and it names no program through its environment. They are a pair or neither, because an
 * engine beside a device from another build proves nothing about either. With neither set, the run
 * exercises the pair the checkout installed: the engine through `@anywhere-x/engine`, the Device
 * through `@anywhere-x/device`.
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

/** The exact bytes this run consumes: engine/device binaries and the installed SDK dist tree. */
async function artifactIdentity() {
  const { engine: engineBin, device: deviceBin } = await smokePair();
  await access(engineBin, constants.X_OK);
  await access(deviceBin, constants.X_OK);
  // Under tsx `import.meta.resolve("@anywhere-x/engine-sdk")` lands on dist/index.js (the package exports), so the parent
  // directory is the frozen dist tree the product imports; the tree digest pins exactly those bytes.
  const sdkDist = realpathSync(join(fileURLToPath(import.meta.resolve("@anywhere-x/engine-sdk")), ".."));
  const sdkPackage = JSON.parse(await readFile(join(sdkDist, "..", "package.json"), "utf8"));
  const consumer = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(sdkPackage.name, "@anywhere-x/engine-sdk");
  assert.equal(sdkPackage.version, consumer.dependencies["@anywhere-x/engine-sdk"]);
  const tree = [];
  async function walk(directory, prefix = "") {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".DS_Store") continue;
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await walk(join(directory, entry.name), `${relative}/`);
      else tree.push(`${relative}:${await sha256File(join(directory, entry.name))}`);
    }
  }
  await walk(sdkDist);
  return {
    engine: await sha256File(engineBin),
    device: await sha256File(deviceBin),
    sdkDistTree: createHash("sha256").update(tree.join("\n")).digest("hex"), sdkFiles: tree.length,
  };
}

async function newSandbox(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "p0-next-smoke-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, "profile"), home = join(root, "home"), config = join(root, "product.yaml");
  await mkdir(home);
  await writeFile(config, "{}\n", { mode: 0o600 });
  return { root, profile, home, config };
}

async function availablePort() {
  const listener = createServer();
  await new Promise((ready, reject) => { listener.once("error", reject); listener.listen(0, host, ready); });
  const { port } = listener.address();
  await new Promise((closed, reject) => listener.close(error => error ? reject(error) : closed()));
  return port;
}

async function beforeDeadline(work, ms, describe) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(describe())), ms); });
    return await Promise.race([work, timeout]);
  } finally { clearTimeout(timer); }
}

/** Same launch contract as rust-engine-smoke.mjs: isolated profile/home, loopback port, IPC shutdown. */
async function startBackend(sandbox) {
  const port = await availablePort();
  const launchId = randomUUID();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key)));
  Object.assign(env, {
    HOME: sandbox.home, USERPROFILE: sandbox.home, APPDATA: sandbox.home, LOCALAPPDATA: sandbox.home, XDG_CONFIG_HOME: sandbox.home,
    TMPDIR: sandbox.root, TMP: sandbox.root, TEMP: sandbox.root,
    HOST: host, PORT: String(port), NODE_ENV: "test",
    ANYWHERE_DEFAULT_USER_ID: owner, ANYWHERE_GLOBAL_HOME: sandbox.home,
    ANYWHERE_PRODUCT_DATA_ROOT: sandbox.profile, ANYWHERE_PRODUCT_CONFIG: sandbox.config,
    ANYWHERE_DEV_LAUNCH_ID: launchId,
  });
  const child = spawn(process.execPath, ["--import", "tsx", join(backendDir, "src/index.ts")], {
    cwd: backendDir, env, detached: process.platform !== "win32", windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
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
      if (fact.phase !== "backend_ready") { lastPhase = `${fact.phase}/${fact.status}`; return; }
      if (fact.launch_id !== launchId || fact.pid !== child.pid || fact.host !== host || fact.port !== port) {
        rejectReady(new Error("Backend readiness did not match this launch"));
      } else if (fact.status === "completed") resolveReady();
    });
  });
  const stop = async () => {
    try {
      const code = await beforeDeadline(stopNodeBackend(child), 20_000, () => "Backend IPC shutdown timed out");
      assert.equal(code, 0, "backend must exit cleanly");
    } catch (error) {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") child.kill("SIGKILL"); else process.kill(-child.pid, "SIGKILL");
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

async function request(baseUrl, path, { body, status = 200, code } = {}) {
  const init = body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const response = await fetch(`${baseUrl}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
  const route = path.split("?")[0];
  let result;
  try { result = await response.json(); }
  catch { throw new Error(`${route} did not return JSON (HTTP ${response.status})`); }
  const declaredCode = typeof result?.code === "string" ? result.code : "none";
  assert.equal(response.status, status, `${route} returned ${response.status} (code=${declaredCode})`);
  if (code) assert.equal(declaredCode, code);
  return result;
}

async function poll(description, signal, read_) {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const result = await read_();
    if (result !== undefined) return result;
    await delay(50, undefined, { signal });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function watchMock(modelKey) {
  const requests = [];
  const starts = channel("http.server.request.start");
  const observe = ({ request }) => {
    if (request.url !== "/v1/responses") return;
    const call = { model: null, scenario: request.headers["x-mock-scenario"] ?? null, correctKey: request.headers.authorization === `Bearer ${modelKey}` };
    requests.push(call);
    request.on("data", chunk => { if (call.model === null) { try { call.model = JSON.parse(chunk.toString("utf8")).model; } catch { /* later chunk */ } } });
  }
  starts.subscribe(observe);
  return { requests, close: () => starts.unsubscribe(observe) };
}

async function waitForEngine(baseUrl, signal) {
  await poll("the Rust engine's /readyz", signal, async () => {
    const response = await fetch(`${baseUrl}/readyz`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    const readiness = await response.json();
    if (response.status === 503) { assert.equal(readiness.ok, false); return undefined; }
    assert.equal(response.status, 200); assert.equal(readiness.ok, true);
    return true;
  });
}

/* ---------- A leg: product HTTP routes on the frozen engine ---------- */

async function builtin(baseUrl) {
  // The backend started its own engine and reports it: up, and not in need of a replacement.
  const backend = await request(baseUrl, "/api/health");
  assert.equal(backend.ok, true);
  assert.equal(backend.engine.state, "healthy");
  assert.equal(typeof backend.engine.pid, "number");
  const me = await request(baseUrl, "/api/auth/me");
  assert.equal(me.authEnabled, false);
  assert.equal(me.user.userId, owner);
  const { connections } = await request(baseUrl, "/api/engine-connections");
  assert.equal(connections.length, 1);
  const [connection] = connections;
  assert.equal(connection.kind, "builtin_local");
  assert.equal(connection.state, "active");
  const health = await request(connection.endpoint, "/healthz");
  assert.equal(health.ok, true);
  assert.equal(health.store, "ok");
  return { connection };
}

// A chat request names a model and its thinking tier together or neither. The fixture model declares one
// tier, and the send names it.
const SMOKE_TIER = "low";

async function installModel(baseUrl, mockUrl, modelKey) {
  const provider = await request(baseUrl, "/api/providers/create", { body: {
    name: "P0 next smoke model", provider_type: "openai", base_url: mockUrl, api_key: modelKey,
  } });
  const model = await request(baseUrl, "/api/models/create", { body: {
    provider_id: provider.id, model: "p0-next-responses", api_format: "responses",
    definition: { extra_headers: { "x-mock-scenario": scenario }, thinking: { levels: [{ name: SMOKE_TIER }] } },
  } });
  assert.ok(model.created && model.id);
  return model.id;
}

async function createSession(baseUrl, connection, modelId, title) {
  const session = await request(baseUrl, "/api/sessions/create", { body: {
    connection_id: connection.connection_id, window_id: "p0-next-smoke-window", selection_revision: "1",
    request_id: randomUUID(), title, model_id: modelId,
  } });
  assert.equal(session.status, "created");
  assert.equal(session.binding_state, "bound");
  assert.equal(session.connection_id, connection.connection_id);
  assert.equal(session.product_id, connection.product_id);
  assert.ok(session.id && session.agent_id && session.engine_session_id);
  return session;
}

const timelineOf = (baseUrl, session) => request(baseUrl, "/api/sessions/timeline/read", { body: {
  session_id: session.id,
  expand_recent: 1,
} });
const statusOf = async (baseUrl, session) => {
  const [item] = (await request(baseUrl, "/api/sessions/status", { body: { session_ids: [session.id] } })).items;
  assert.equal(item?.result, "ok");
  assert.equal(item.session_id, session.id);
  assert.equal(item.main_agent_id, session.agent_id);
  return item;
};

function productStream(baseUrl, session, opening, signal) {
  const stop = new AbortController();
  const observationSignal = AbortSignal.any([signal, stop.signal]);
  const state = { ready: false, observation: undefined, ended: false, failure: undefined };
  let firstPage = opening;
  const done = (async () => {
    try {
      const source = {
        async readOpening() {
          if (!firstPage) return timelineOf(baseUrl, session);
          const page = firstPage;
          firstPage = undefined;
          return page;
        },
        connect: cursor => connectSessionUpdates({
          url: path => `${baseUrl}${path}`,
          authHeaders: {},
          fetchFn: (url, init) => fetch(url, { ...init, redirect: "error" }),
          parse: async response => {
            await response.body?.cancel();
            throw new Error(`Product SSE returned HTTP ${response.status}`);
          },
        }, "/api/sessions/updates/subscribe", session.id, cursor, observationSignal),
      };
      for await (const observation of observeSession(source, session.id, observationSignal, () => { state.ready = true; })) {
        state.observation = observation;
      }
    } catch (error) { if (!observationSignal.aborted) state.failure = error; }
    finally { state.ended = true; }
  })();
  const check = (description, predicate) => poll(description, signal, () => {
    if (state.failure) throw state.failure;
    assert.ok(!state.ended, "product SSE ended before the expected state");
    return predicate(state.observation) || undefined;
  });
  return { state, check, async close() { stop.abort(); await done; } };
}

test("A-leg · product routes on the frozen engine through the product-managed connection", { timeout: 190_000 }, async t => {
  t.diagnostic(`artifacts ${JSON.stringify(await artifactIdentity())}`);
  const sandbox = await newSandbox(t);
  const mock = await startMockModel();
  const modelKey = `p0-next-fixture-${randomUUID()}`;
  const observed = watchMock(modelKey);
  let backend, stream;
  try {
    backend = await startBackend(sandbox);
    const { connection } = await builtin(backend.baseUrl);
    await waitForEngine(connection.endpoint, t.signal);
    const modelId = await installModel(backend.baseUrl, mock.baseUrl, modelKey);
    const session = await createSession(backend.baseUrl, connection, modelId, "P0 next A-leg");
    t.diagnostic("A-leg create: product POST /api/sessions/create → SDK createSessionNext → POST /sessions/create");

    const empty = await timelineOf(backend.baseUrl, session);
    assert.equal(empty.snapshot.session_id, session.id);
    assert.equal(empty.snapshot.main_agent_id, session.agent_id);
    assert.equal(empty.snapshot.lifecycle, "active");
    assert.equal(empty.snapshot.activity, "idle");
    assert.deepEqual(empty.items, []);
    assert.equal(empty.before, null);
    assert.ok(empty.observation_cursor);
    t.diagnostic("A-leg first screen: product POST /api/sessions/timeline/read → empty active session with an observation cursor");

    stream = productStream(backend.baseUrl, session, empty, t.signal);
    await stream.check("product SSE ready", () => stream.state.ready);
    const requestId = randomUUID();
    const sent = await request(backend.baseUrl, "/api/sessions/chat", { body: {
      session_id: session.id, model_id: modelId, thinking: SMOKE_TIER, request_id: requestId, content: prompt,
    } });
    assert.equal(sent.status, "delivered");
    t.diagnostic("A-leg first send: product POST /api/sessions/chat → SDK submitSessionInput → POST /sessions/inputs/submit");

    const terminal = await stream.check("the committed product SSE turn", observation => {
      if (observation?.snapshot?.activity !== "idle") return undefined;
      const items = [...observation.items.values()];
      const run = items.find(item => item.kind === "run" && item.trigger?.request_id === requestId);
      return run?.outcome != null && items.some(item => item.kind === "assistant_message" && item.run_id === run.run_id)
        ? observation : undefined;
    });
    assert.equal(terminal.snapshot.session_id, session.id);
    assert.equal(terminal.snapshot.main_agent_id, session.agent_id);
    const items = [...terminal.items.values()];
    const runs = items.filter(item => item.kind === "run");
    assert.equal(runs.length, 1);
    const [run] = runs;
    assert.ok(run.run_id);
    assert.equal(run.agent_id, session.agent_id);
    assert.equal(run.trigger.request_id, requestId);
    assert.equal(run.outcome, "completed", `terminal reason=${run.stop_reason?.kind}`);
    assert.equal(run.stop_reason.kind, "model_completed");
    const inputs = items.filter(item => item.kind === "input");
    assert.deepEqual(inputs.map(item => [item.run_id, item.request_id, item.input.kind, item.input.text]),
      [[run.run_id, requestId, "message", prompt]]);
    const replies = items.filter(item => item.kind === "assistant_message");
    assert.deepEqual(replies.map(item => [item.run_id, item.text]), [[run.run_id, answer]]);
    const cursor = observationCursor(terminal);
    assert.ok(cursor);
    assert.notEqual(cursor, empty.observation_cursor);
    const committed = await timelineOf(backend.baseUrl, session);
    assert.equal(committed.observation_cursor, cursor);
    assert.deepEqual(committed.snapshot, terminal.snapshot);
    assert.equal(committed.items.length, terminal.items.size);
    assert.deepEqual(new Map(committed.items.map(item => [item.item_id, item])), terminal.items);
    t.diagnostic("A-leg SSE: product POST /api/sessions/updates/subscribe delivered the durable reply and completed Run at the same cursor as re-reading the timeline");
    assert.ok(observed.requests.length >= 1 && observed.requests.every(call => call.scenario === scenario && call.correctKey));

    const parked = await statusOf(backend.baseUrl, session);
    assert.equal(parked.summary.last_completed.outcome, "completed");
    assert.equal(parked.summary.last_completed.run_id, run.run_id);
    t.diagnostic("A-leg status: product POST /api/sessions/status → SDK readSessionStatuses → POST /sessions/status/read");

    await stream.close();
    stream = undefined;
    const archived = await request(backend.baseUrl, "/api/sessions/update", { body: { id: session.id, archived: true } });
    assert.equal(archived.id, session.id);
    assert.equal(archived.engine_archived, true, "archive must return the engine's confirmation");
    const [after] = (await request(backend.baseUrl, "/api/sessions/status", { body: { session_ids: [session.id] } })).items;
    assert.equal(after.result, "archived");
    assert.equal(after.session_id, session.id);
    t.diagnostic("A-leg archive: product update confirmed the engine archive and the product status reflected it");
  } finally {
    try { await stream?.close(); } catch { /* already closed */ }
    try { await backend?.stop(); }
    finally { observed.close(); await mock.close(); }
  }
});

/* ---------- B leg: SDK same-generation entries against the frozen engine (fixture identity) ---------- */

test("B-leg · SDK same-generation entries (create → timeline/read → updates/subscribe → inputs/submit → status/read)", { timeout: 120_000 }, async t => {
  const executablePath = (await smokePair()).engine;
  const sandbox = await newSandbox(t);
  const engine = await startEngine({
    executablePath, dataDir: join(sandbox.root, "engine"), host, port: 0,
    config: {
      server: {
        deployment_mode: "single",
        local_devices: "deny",
        transport_key: generateKeyPair().privatePem,
        master_keys: { active: "fixture", keys: [{ kid: "fixture", key: randomBytes(32).toString("base64") }] },
      },
      components: { store: { type: "sqlite", config: { path: "engine.db" } }, message_bus: { type: "in_process" } },
      auth: { allow_product_registration: true },
    },
  });
  const mock = await startMockModel();
  const modelKey = `p0-next-fixture-${randomUUID()}`;
  const observed = watchMock(modelKey);
  const subscribeAbort = new AbortController();
  let subscription, subscribed;
  try {
    await waitForEngine(engine.baseUrl, t.signal);
    // One-off synthetic product identity. Credentials stay in this isolated fixture and are never printed.
    const registration = await registerProduct({ baseUrl: engine.baseUrl, name: "P0 next-generation smoke" });
    // The frozen SDK requires explicit auth/key versions on every JWT (product scopes do the same through the
    // connection directory); the connection-test probe is the SDK's own way to learn them.
    const { identity, discovery } = await probeProductIdentity({ baseUrl: engine.baseUrl,
      privateKeyPem: registration.private_key_pem, productId: registration.product_id });
    assert.equal(identity.product_id, registration.product_id);
    const client = new AnywhereClient({ baseUrl: engine.baseUrl, authorizationContextId: randomUUID(),
      auth: jwtAuth(registration.private_key_pem, registration.product_id, {
        productAuthVersion: identity.product_auth_version, productKeyVersion: identity.product_key_version }) });
    const sealedKey = sealValue(modelKey, discovery.public_key_pem);

    const created = await client.createSessionNext({ request_id: "p0-next-create-1", metadata: { source: "p0-next-smoke" } });
    assert.deepEqual(created, { request_id: "p0-next-create-1", session_id: created.session_id, main_agent_id: "m", status: "created" });
    t.diagnostic(`B-leg create: SDK createSessionNext → POST /sessions/create → ${JSON.stringify(created)}`);

    const opening = await client.readSessionTimeline(created.session_id);
    assert.equal(opening.snapshot.session_id, created.session_id);
    assert.equal(opening.snapshot.lifecycle, "active");
    assert.equal(opening.snapshot.activity, "idle");
    assert.equal(opening.snapshot.main_agent_id, "m");
    assert.deepEqual(opening.snapshot.agents.map(agent => [agent.agent_id, agent.status, agent.context_usage]),
      [["m", "idle", null]]);
    assert.deepEqual(opening.snapshot.metadata, { source: "p0-next-smoke" }, "creation metadata is projected on the opening snapshot");
    assert.deepEqual(opening.items, []);
    assert.equal(opening.before, null);
    assert.ok(opening.observation_cursor);
    t.diagnostic(`B-leg first screen: SDK readSessionTimeline → POST /sessions/timeline/read → idle, items=0, cursor=${opening.observation_cursor}`);

    // Subscribe from the opening cursor: the SDK yields one reduced ObservationState per applied frame
    // (live_snapshot / live / update / reset), so we read snapshot + merged items instead of raw frames.
    const states = [];
    let ready = false;
    let streamError;
    subscription = client.subscribeSessionUpdates(created.session_id, {
      signal: AbortSignal.any([t.signal, subscribeAbort.signal]),
      onReady: () => { ready = true; },
    });
    subscribed = (async () => { for await (const state of subscription) states.push(state); })()
      .catch(error => { streamError = error; });
    const waitState = (description, predicate) => poll(description, t.signal, () => {
      if (streamError) throw streamError;
      return states.find(predicate);
    });
    await waitState("the SDK SSE initial live snapshot", () => ready);

    // The isolated engine has the same master-keyring setup as the product's embedded runtime.
    const submitted = await client.submitSessionInput({
      session_id: created.session_id, request_id: "p0-next-input-1",
      input: { kind: "message", text: prompt },
      config: {
        agent: { name: "assistant", model_policy: { model_id: "p0-next-catalog" }, tools: [] },
        models: [{
          id: "p0-next-catalog", provider: "openai-responses", name: "p0-next-wire-model",
          base_url: mock.baseUrl, api_key: sealedKey,
          context_window_tokens: 32768, max_tokens: 1024, input_types: ["text/plain"],
          default_thinking_level: "medium", thinking_levels: [{ id: "medium" }],
          extra_headers: { "x-mock-scenario": scenario },
        }],
        permission: { preset: "readonly" },
      },
    });
    assert.deepEqual(submitted, { request_id: "p0-next-input-1", status: "accepted" });
    t.diagnostic("B-leg first send: SDK submitSessionInput → POST /sessions/inputs/submit → accepted");

    const running = await waitState("observation state with activity=running", s => s.snapshot?.activity === "running");
    const runId = running.snapshot.agents[0].run_id;
    assert.ok(runId);
    assert.equal(running.snapshot.agents[0].config_request_id, "p0-next-input-1");
    assert.equal(running.snapshot.agents[0].model_id, "p0-next-catalog");
    assert.ok(running.snapshot.queued_inputs.length === 0, "the queued input is admitted before running");
    assert.ok([...running.items.values()].some(item => item.kind === "input" && item.run_id === runId && item.request_id === "p0-next-input-1"));
    t.diagnostic(`B-leg SSE: SDK subscribeSessionUpdates → POST /sessions/updates/subscribe → running run_id=${runId}`);

    const terminal = await waitState("observation state with activity=idle after running", s => s.snapshot?.activity === "idle" && s.epoch === running.epoch
      && [...s.items.values()].some(item => item.kind === "run" && item.run_id === runId && item.outcome === "completed"));
    const items = [...terminal.items.values()];
    assert.equal(items.filter(item => item.kind === "run" && item.run_id === runId && item.outcome === "completed").length, 1);
    assert.equal(items.filter(item => item.kind === "assistant_message" && item.text === answer).length, 1);
    const terminalCursor = observationCursor(terminal);
    assert.ok(terminalCursor, "the terminal update confirms a committed cursor");
    t.diagnostic(`B-leg SSE terminal: run ${runId} completed, one assistant_message, cursor=${terminalCursor}`);

    const status = await client.readSessionStatuses([created.session_id]);
    assert.deepEqual(status.items.map(item => [item.session_id, item.result, item.lifecycle, item.activity]), [[created.session_id, "ok", "active", "idle"]]);
    t.diagnostic("B-leg status: SDK readSessionStatuses → POST /sessions/status/read → ok/active/idle");

    const page = await client.readSessionTimeline(created.session_id);
    assert.equal(page.snapshot.activity, "idle");
    assert.deepEqual(page.snapshot.agents.map(agent => [
      agent.agent_id, agent.status, agent.model_id, agent.thinking_level, agent.config_request_id,
    ]), [["m", "idle", "p0-next-catalog", "medium", "p0-next-input-1"]]);
    assert.equal(page.items.filter(item => item.kind === "run" && item.outcome === "completed").length, 1, "exactly one completed run in the committed timeline");
    assert.equal(page.items.filter(item => item.kind === "assistant_message").length, 1, "exactly one assistant_message");
    assert.equal(page.observation_cursor, terminalCursor, "re-read opening cursor equals the terminal update cursor");
    assert.ok(observed.requests.length >= 1, "the mock must have received the same-generation turn");
    assert.ok(observed.requests.every(call => call.scenario === scenario && call.correctKey),
      "the same-generation model call must carry the decrypted fixture key");
    for (const publicPayload of [page, status, terminal.snapshot, items]) {
      const json = JSON.stringify(publicPayload);
      assert.ok(!json.includes(modelKey), "public observations must omit the model credential");
      assert.ok(!json.includes(sealedKey.$enc), "public observations must omit the transport envelope");
    }
    t.diagnostic(`B-leg timeline re-read: one completed run, one assistant_message, cursor aligned (${page.items.length} items), model authorization verified`);
  } finally {
    // End the long-lived subscription before stopping the engine; otherwise the generator keeps the test alive.
    subscribeAbort.abort();
    try { await subscription?.return(undefined); await beforeDeadline(subscribed ?? Promise.resolve(), 5_000, () => "subscription drain timed out"); }
    catch { /* an aborted subscription is the intended end state */ }
    finally {
      try { observed.close(); await mock.close(); }
      finally { assert.deepEqual(await engine.stop(), { how: "terminated", code: 0 }); }
    }
  }
});
