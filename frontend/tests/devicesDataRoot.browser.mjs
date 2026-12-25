// Real device editor against an isolated API fixture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import { rootCertificates } from "node:tls";
import { createDeviceShareFixture, checkDeviceShareSettings } from "./deviceShareSettingsChecks.browser.mjs";
import { fulfillSessionCatalog, isSessionCatalogRequest } from "./fixtures/sessionCatalog.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, "CHAT_TEST_URL must identify the isolated source server");
const browser = await chromium.launch({ headless: true });
const owner = "device-fixture-owner";
const rows = [], calls = [], unexpected = [], errors = [];
const fixtureCatalogues = new Map([[owner, rows]]);
let fixtureAccount = owner, fixtureIncludesBuiltin = true;
const requests = suffix => calls.filter(({ path }) => path === `/api/devices${suffix}`).map(({ body }) => body);
const checks = () => requests("/https-install/check-host");
const installs = () => requests("/https-install");
const installDecisions = () => requests("/https-install/decision");
const startChecks = () => requests("/https-start/check-host");
const starts = () => requests("/https-start");
const reinstalls = () => requests("/https-start/reinstall");
const configurationReads = () => requests("/https-configuration/read");
const testCalls = () => requests("/test");
const fingerprint = `SHA256:${"a".repeat(42)}A`;
const ca = rootCertificates[0].trim();
const fixtureTokenFor = id => `synthetic-device-token-for-${id}`;
const share = createDeviceShareFixture(fixtureTokenFor);
let failNextList = false, abortNextCreateReply = false, denyNextWsUpdate = false;
let failNextCheck = false, expireNextInstall = false, abortNextInstallReply = false;
let nextCheckFailure, nextInstallFailure, nextInstallPreview, nextStartCheckFailure, nextStartFailure;
let untrustedNextStartCheck = false;
let checkBarrier, installBarrier, wsStatusBarrier, httpsStatusBarrier, holdStartCheckReply, holdRuntimeActionReply;
let wsTestOk = false, httpsTestCode;
// Device settings read WS devices from the builtin connection's view: a device issued by that
// engine and product is probed there, while a device bound to another connection only shows its owner.
const builtinEngineId = "fixture-local", builtinEngineUrl = "http://127.0.0.1:9010";
/** The endpoints the builtin Engine can reach in this fixture, each with the one token it accepts. */
// Endpoints a check may be asked about, each with the Engine that issued it; the token is what lets that Engine
// reach the device, and an endpoint with no token here is one its own Engine cannot reach.
const wsCheckReachable = new Map(), wsCheckTokens = new Map();
/** Accounts created on a target by a root login, one per host and name. */
const createdAccounts = [];
/** SSH accounts whose password the product is asked to remember. `root` is never among them. */
const rememberedSshAccounts = new Set();
const sshAccountOf = (host, port, username) => `${username}@${host}:${port}`;
const remembersPassword = (host, port, username) => rememberedSshAccounts.has(sshAccountOf(host, port, username));
/** Apply what a request says about remembering. The server never remembers root, whatever is asked. */
const applyRemember = (body, host, port, username) => {
  const account = sshAccountOf(host, port, username);
  if (body.remember_password === true && username !== "root") rememberedSshAccounts.add(account);
  else if (body.remember_password === false) rememberedSshAccounts.delete(account);
};
const isBuiltinWsRow = row => row.type === "ws" && row.ws?.engine_url === builtinEngineUrl && row.ws.product_id === "fixture-product";
// A hand-written gate must fail with its own label instead of leaving the process alive forever.
const gated = label => {
  const gate = Promise.withResolvers();
  let timer;
  gate.promise = Promise.race([
    gate.promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Fixture gate "${label}" was never released`)), 30000); }),
  ]);
  gate.release = value => { clearTimeout(timer); gate.resolve(value); };
  return gate;
};
const incompatibleProtocol = "DEVICE_PROTOCOL_INCOMPATIBLE";
const incompatibleArtifact = "SSH_DEVICE_ARTIFACT_INCOMPATIBLE";
const protocolMessage = "设备 Runtime 的协议版本不兼容。请更新 Runtime，或检查所选引擎的版本。";
const artifactMessage = "请更新 Anywhere 桌面安装包后重试";
const receipts = new Map(), confirmations = new Map();
const httpsStatusCodes = new Map(), startConfirmations = new Map();
const stoppedRuntimes = new Set();

function recordInstall(rows, checked, {
  device_id = `install-${String(rows.length).padStart(4, "0")}`,
  root_path = checked.root_path.startsWith("~/")
    ? posix.join("/home/operator", checked.root_path.slice(2)) : posix.normalize(checked.root_path),
  manual = true,
} = {}) {
  const receipt = { id: `installed-row-${rows.length}`, device_id, created: true };
  rows.push({ id: receipt.id, device_id, name: checked.name, type: "http", enabled: true,
    base_url: `https://${checked.ssh.host}:${checked.https_port}`, config: { root_path },
    tls_ca_pem: ca, device_token_configured: true, headers_configured: true, updated_at: "2026-04-02T09:00:00.000Z",
    https_installed: true, ssh_management: { ...checked.ssh },
    ...(manual ? { https_runtime_mode: "manual", https_autostart: false } : {}) });
  if (manual) stoppedRuntimes.add(device_id);
  receipts.set(checked.request_id, receipt);
  return receipt;
}

const context = await browser.newContext({ locale: "zh-CN", serviceWorkers: "block" });
const page = await context.newPage();
try {
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    const nativeFetch = window.fetch;
    window.fetch = async (input, options) => {
      const response = await nativeFetch(input, options);
      if (!String(input).endsWith("/engine-connections/device-host/selection") || !response.ok) return response;
      // Keep the route fixture's NDJSON claim open until the renderer cancels its selection.
      const bytes = new Uint8Array(await response.arrayBuffer());
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          if (options.signal.aborted) controller.close();
          else options.signal.addEventListener("abort", () => controller.close(), { once: true });
        },
      });
      return new Response(stream, { status: response.status, headers: response.headers });
    };
  });
  await page.route(`${origin}/device-root-test`, route => route.fulfill({
    contentType: "text/html", body: '<html><body><div id="root"></div></body></html>',
  }));
  await context.route(url => url.origin === origin && url.pathname.startsWith("/api/"), async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const rows = fixtureCatalogues.get(fixtureAccount); // Capture the account when the request arrives.
    const body = request.method() === "GET" ? null : request.postDataJSON();
    calls.push({ path, body });
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (path.startsWith("/api/devices/share/") || path === "/api/engine-connections" || path === "/api/engine-connections/device-host/selection") {
      return share.handle({ path, body, route, request, rows, account: fixtureAccount, includeBuiltin: fixtureIncludesBuiltin, json });
    }
    if (isSessionCatalogRequest(path) && request.method() === "GET") return fulfillSessionCatalog(route, []);
    switch (path) {
      case "/api/devices":
        if (failNextList) {
          failNextList = false;
          return json({ error: "Fixture list unavailable" }, 503);
        }
        return json({ items: rows, default_device_id: null, ssh_devices_available: true });
      case "/api/settings/device-env":
        return json({ public_env: {}, devices: rows.map(row => ({ device_id: row.device_id, env: {} })) });
      case "/api/devices/status": {
        if (wsStatusBarrier) await wsStatusBarrier;
        if (httpsStatusBarrier) await httpsStatusBarrier;
        // Like the backend, a WS device is answered only by the Engine connection that issued it. A request names
        // either one Engine for everything (`connection_id`) or one view per device (`devices`).
        const issuerOf = row => isBuiltinWsRow(row) ? builtinEngineId : "cloud-connection";
        const verdict = (row, connection_id) => {
          const { device_id, type } = row;
          const error_code = type === "ws"
            ? (!connection_id ? "ENGINE_CONTEXT_REQUIRED"
              : issuerOf(row) !== connection_id ? "WS_DEVICE_ENGINE_MISMATCH"
                : wsTestOk ? undefined : "WS_DEVICE_UNREACHABLE")
            : (httpsStatusCodes.get(device_id) ?? (stoppedRuntimes.has(device_id) ? "HTTPS_DEVICE_UNREACHABLE" : undefined));
          // Like the backend: a Runtime that answered with an incompatible protocol is running — it stays
          // online with its refusal code, which is what makes an upgrade meaningful for it.
          const online = type === "ws" ? !error_code
            : error_code === "DEVICE_PROTOCOL_INCOMPATIBLE" ? true
            : type === "http" && !error_code;
          return { device_id, type, online, ...(error_code ? { error_code } : {}) };
        };
        // A view leaves out a WS device it did not issue rather than judging it from the wrong Engine.
        const asked = Array.isArray(body?.devices)
          ? body.devices.map(view => [rows.find(row => row.device_id === view.device_id), view.connection_id])
          : rows.map(row => [row, body?.connection_id]);
        return json({ engine_reachable: true, devices: asked.flatMap(([row, connection_id]) =>
          row && !(row.type === "ws" && connection_id && issuerOf(row) !== connection_id) ? [verdict(row, connection_id)] : []) });
      }
      case "/api/devices/create": {
        const { device_token, headers, ...publicBody } = body;
        const { type, device_id, config } = publicBody;
        assert.match(device_id, /^[A-Za-z0-9_-]{12}$/);
        assert.ok(type === "http" || type === "ws");
        if (rows.some(row => row.device_id === device_id)) return json({ error: "Fixture ID conflict", code: "DEVICE_ID_EXISTS" }, 409);
        const id = `${type}-row-${rows.length + 1}`;
        const root_path = config.root_path.startsWith("/") ? posix.normalize(config.root_path) : win32.normalize(config.root_path);
        rows.push({ ...publicBody, id, config: { root_path }, headers_configured: !!headers,
          device_token_configured: !!device_token, created_at: "2026-04-02T08:00:00.000Z", updated_at: "2026-04-02T08:00:00.000Z" });
        if (abortNextCreateReply) {
          abortNextCreateReply = false;
          return route.abort("failed");
        }
        return json({ id, device_id, created: true });
      }
      case "/api/devices/update": {
        const row = rows.find(item => item.id === body.id);
        assert.ok(row);
        if (Object.keys(body).sort().join(",") === "enabled,id") {
          assert.equal(row.https_installed, true);
          assert.equal(typeof body.enabled, "boolean");
          row.enabled = body.enabled;
          row.updated_at = new Date().toISOString();
          return json({ id: body.id, updated: true });
        }
        assert.equal(body.device_id, row.device_id);
        const { device_token, headers, ...publicBody } = body;
        if (denyNextWsUpdate && row.type === "ws") {
          denyNextWsUpdate = false;
          return json({ error: `Fixture upstream error ${device_token}`, code: "INVALID_ARGUMENT" }, 400);
        }
        Object.assign(row, publicBody, device_token ? { device_token_configured: true } : {}, headers ? { headers_configured: true } : {});
        return json({ id: body.id, updated: true });
      }
      case "/api/devices/ws-check": {
        // The Engine is asked, before saving, whether an endpoint and token reach a live device of its own.
        // The request names the Engine and nothing about its address or product: those follow from the choice.
        // A device is answered by the Engine that issued it, whichever that is. Another Engine's view of it is
        // a mismatch; the issuing Engine's own reach of it is what the token says.
        assert.deepEqual(Object.keys(body).sort(), ["connection_id", "device_endpoint", "device_token", "root_path"]);
        // The device may still be being created, so the catalogue cannot say who issued it: the registration can.
        assert.ok(wsCheckReachable.has(body.device_endpoint), `the fixture only knows these endpoints: ${body.device_endpoint}`);
        if (body.connection_id !== wsCheckReachable.get(body.device_endpoint)) return json({ ok: false, code: "WS_DEVICE_ENGINE_MISMATCH", error: "Not this Engine's device" }, 409);
        if (body.device_token !== wsCheckTokens.get(body.device_endpoint)) return json({ ok: false, code: "WS_DEVICE_UNREACHABLE", error: "Unreachable" }, 502);
        return json({ ok: true, system_info: { hostname: "build-01", os: "linux", arch: "x86_64" } });
      }
      case "/api/devices/test": {
        const row = rows.find(item => item.id === body.id);
        if (row?.type === "http") {
          assert.deepEqual(body, { id: row.id, connection_id: "fixture-local" });
          if (httpsTestCode) return json({ code: httpsTestCode, error: "opaque HTTPS diagnosis" }, httpsTestCode === incompatibleProtocol ? 409 : 502);
          return json({ ok: true, capabilities: { shell: true } });
        }
        assert.equal(row?.type, "ws");
        // Only the builtin connection may probe its own WS devices; any other connection is rejected.
        if (body.connection_id !== builtinEngineId) return json({ error: "Opaque fixture hint", code: "WS_DEVICE_ENGINE_MISMATCH" }, 409);
        if (!isBuiltinWsRow(row)) return json({ error: "Opaque fixture hint", code: "WS_DEVICE_ENGINE_MISMATCH" }, 409);
        return wsTestOk ? json({ ok: true, capabilities: { shell: true } })
          : json({ error: "Opaque fixture hint", code: "WS_DEVICE_UNREACHABLE" }, 409);
      }
      case "/api/devices/https-install/check-host": {
        assert.deepEqual(Object.keys(body).sort(), ["connection_id", "https_port", "name", "request_id", "root_path", "ssh"]);
        assert.deepEqual(Object.keys(body.ssh).sort(), ["host", "port", "username"]);
        assert.match(body.request_id, /^[0-9a-f-]{36}$/);
        if (checkBarrier) await checkBarrier;
        if (failNextCheck) {
          failNextCheck = false;
          return json({ error: "Opaque check failure" }, 503);
        }
        if (nextCheckFailure) {
          const { status, code, error, retryable } = nextCheckFailure;
          nextCheckFailure = undefined;
          return route.fulfill({ status, json: { code, error, retryable }, headers: { "cache-control": "no-store" } });
        }
        const prior = [...confirmations].find(([, checked]) => checked.request_id === body.request_id);
        if (prior) assert.deepEqual(body, prior[1], "an installation request cannot change its target");
        const confirmation_id = prior?.[0] ?? randomUUID();
        confirmations.set(confirmation_id, body);
        return json({ confirmation_id, host: body.ssh.host, port: body.ssh.port, fingerprint,
          ...(remembersPassword(body.ssh.host, body.ssh.port, body.ssh.username) ? { password_remembered: true } : {}),
          // Like the backend: root is not refused here, but the risk rides the check so the user sees it
          // before any password is typed, and the installation must then carry an explicit acknowledgement.
          ...(body.ssh.username === "root" ? { root_warning: true } : {}) });
      }
      case "/api/devices/https-install": {
        assert.equal(request.method(), "POST");
        // A password is sent unless the server already remembers one for the account; whether to remember
        // it is said each time. Root is never remembered, whatever is asked.
        const { confirmation_id, connection_id, request_id } = body;
        const checked = confirmations.get(confirmation_id);
        const remembered = !!checked && remembersPassword(checked.ssh.host, checked.ssh.port, checked.ssh.username);
        // Root may carry an explicit acknowledgement of its risk; nothing else may, and root never asks to be kept.
        const root = checked?.ssh.username === "root";
        assert.equal(Object.hasOwn(body, "accept_root_risk") && !root, false, "only a root installation acknowledges a risk");
        assert.deepEqual(Object.keys(body).sort(), ["confirmation_id", "connection_id", "request_id",
          ...(remembered ? [] : ["password"]), ...(root ? [] : ["remember_password"]),
          ...(root && Object.hasOwn(body, "accept_root_risk") ? ["accept_root_risk"] : [])].sort());
        assert.equal(typeof body.remember_password, root ? "undefined" : "boolean");
        assert.equal(checked?.connection_id, connection_id);
        assert.equal(checked?.request_id, request_id);
        if (checked) applyRemember(body, checked.ssh.host, checked.ssh.port, checked.ssh.username);
        // Root cannot carry the Runtime. Its own code says so, so the client can offer the dedicated account
        // instead of only reporting a failure. Nothing is installed and no password is remembered.
        if (checked?.ssh.username === "root") {
          rememberedSshAccounts.delete(sshAccountOf(checked.ssh.host, checked.ssh.port, "root"));
          return json({ code: "SSH_DEVICE_ACCOUNT_ROOT", error: "The Runtime cannot run as root", retryable: false }, 422);
        }
        if (installBarrier) await installBarrier;
        if (expireNextInstall) {
          expireNextInstall = false;
          confirmations.delete(confirmation_id);
          return json({ code: "HTTPS_INSTALL_CONFIRMATION_EXPIRED", error: "Confirmation expired" }, 409);
        }
        if (nextInstallFailure) {
          const { status, code, error } = nextInstallFailure;
          nextInstallFailure = undefined;
          return route.fulfill({ status, json: { code, error, retryable: false }, headers: { "cache-control": "no-store" } });
        }
        if (nextInstallPreview) {
          const preview = nextInstallPreview;
          nextInstallPreview = undefined;
          return json(preview);
        }
        const receipt = receipts.get(request_id) ?? recordInstall(rows, checked);
        if (abortNextInstallReply) {
          abortNextInstallReply = false;
          return route.abort("failed");
        }
        return json(receipt);
      }
      case "/api/devices/https-start/check-host": {
        assert.equal(request.method(), "POST");
        const row = rows.find(item => item.id === body.id);
        const { action } = body;
        assert.equal(row?.https_installed, true);
        const ssh = row.ssh_management;
        assert.ok(ssh, "Runtime management requires a saved SSH address");
        assert.equal(row.enabled, true);
        assert.ok(!row.managed_by);
        assert.equal(row.https_runtime_mode, "manual");
        assert.ok([undefined, "stop", "upgrade"].includes(action));
        assert.deepEqual(body, { id: row.id, connection_id: "fixture-local", expected_connection_revision: "1",
          expected_updated_at: row.updated_at, ...(action === undefined ? {} : { action }) });
        if (nextStartCheckFailure) {
          const code = nextStartCheckFailure;
          nextStartCheckFailure = undefined;
          return json({ code, error: "Opaque Runtime action failure", retryable: false }, 409);
        }
        const confirmation_id = randomUUID();
        const reply = { confirmation_id, host: ssh.host, port: ssh.port, fingerprint, trusted: true,
          ...(remembersPassword(ssh.host, ssh.port, ssh.username) ? { password_remembered: true } : {}) };
        if (untrustedNextStartCheck) {
          untrustedNextStartCheck = false;
          return json({ ...reply, trusted: false });
        }
        startConfirmations.set(confirmation_id, { row, connection_id: body.connection_id, action, ssh });
        if (holdStartCheckReply) await holdStartCheckReply();
        return json(reply);
      }
      case "/api/devices/https-install/create-account": {
        // The root password is spent here, once, on creating the account that installs. A created account is
        // remembered as the catalogue says: the wizard carries on with it and never signs in as root again.
        const { confirmation_id, password, username, new_password, remember_password } = body;
        const checked = confirmations.get(confirmation_id);
        assert.ok(checked, "creating an account requires the host check it was confirmed for");
        assert.equal(checked.ssh.username, "root", "only a root login creates a dedicated account");
        assert.ok(password, "the root password signs in once, to create the account");
        assert.match(username, /^[a-z][a-z0-9_-]{0,31}$/);
        assert.ok(new_password);
        assert.equal(createdAccounts.some(entry => entry.username === username && entry.host === checked.ssh.host), false,
          "the target cannot already have this account name");
        createdAccounts.push({ host: checked.ssh.host, port: checked.ssh.port, username });
        if (remember_password === true) rememberedSshAccounts.add(sshAccountOf(checked.ssh.host, checked.ssh.port, username));
        return json({ username, ...(remember_password === true ? { password_remembered: true } : {}) });
      }
      case "/api/devices/ssh-password/forget": {
        // Forgetting is the owner's own choice: it needs no Engine connection and no host check.
        assert.deepEqual(Object.keys(body).sort(), ["host", "port", "username"]);
        rememberedSshAccounts.delete(sshAccountOf(body.host, body.port, body.username));
        return json({ forgotten: true });
      }
      case "/api/devices/https-start": {
        assert.equal(request.method(), "POST");
        const checked = startConfirmations.get(body.confirmation_id);
        assert.ok(checked, "an SSH Runtime action requires a fresh, unconsumed host confirmation");
        const { row, connection_id, action, ssh } = checked;
        // A remembered password is supplied by the server, so the request carries none: sending one would be
        // a second copy of the same secret. Otherwise the password is sent, and whether to remember it.
        const remembered = remembersPassword(ssh.host, ssh.port, ssh.username);
        const keys = remembered ? ["confirmation_id", "connection_id", "id", "remember_password"]
          : ["confirmation_id", "connection_id", "id", "password", "remember_password"];
        assert.deepEqual(Object.keys(body).sort(), action === undefined ? keys : ["action", ...keys]);
        assert.equal(typeof body.remember_password, "boolean");
        assert.equal(row.ssh_management.username, ssh.username);
        applyRemember(body, ssh.host, ssh.port, ssh.username);
        assert.equal(body.action, action, "the host confirmation binds the requested action");
        assert.equal(body.id, row.id);
        assert.equal(body.connection_id, connection_id);
        if (remembered) assert.equal(body.password, undefined, "a remembered password is not sent again");
        else assert.ok(body.password, "a password is required even when the SSH host is already trusted");
        startConfirmations.delete(body.confirmation_id);
        if (holdRuntimeActionReply) await holdRuntimeActionReply();
        if (nextStartFailure) {
          const code = nextStartFailure;
          nextStartFailure = undefined;
          const directoryUnavailable = code === "HTTPS_UPGRADE_DIRECTORY_UNAVAILABLE";
          const invalidHostConfiguration = code === "SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE" || code === "SSH_DEVICE_INSTALL_PATH_UNSAFE";
          const status = directoryUnavailable ? 502 : invalidHostConfiguration ? 422 : 409;
          return json({ code, error: "Opaque Runtime action failure", retryable: directoryUnavailable }, status);
        }
        const receipt = { id: row.id, device_id: row.device_id };
        if (action === "stop") {
          stoppedRuntimes.add(row.device_id);
          return json({ ...receipt, stopped: true });
        }
        if (action === "upgrade") return json({ ...receipt, updated: true, running: !stoppedRuntimes.has(row.device_id) });
        assert.equal(action, undefined);
        stoppedRuntimes.delete(row.device_id);
        return json({ ...receipt, started: true });
      }
      default:
        unexpected.push(path);
        return json({}, 501);
    }
  });
  await page.goto(`${origin}/device-root-test`);
  await page.evaluate(async () => {
    await import("/src/styles/common.css");
    await import("/src/styles/theme/light.css");
    await import("/node_modules/element-plus/dist/index.css");
    const { createApp, h, ref } = await import("/node_modules/.vite/deps/vue.js");
    const { default: ElementPlus } = await import("/node_modules/.vite/deps/element-plus.js");
    const source = await (await fetch("/src/stores/app.ts")).text();
    const { createPinia } = await import(source.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
    const { engineDirectory } = await import("/src/services/engineSelection.ts");
    const { default: Devices } = await import("/src/components/settings/DevicesSettings.vue");
    const routerSource = await (await fetch("/src/router/index.ts")).text();
    const { createRouter, createMemoryHistory } = await import(routerSource.match(/from "([^"]*vue-router.js[^"]*)"/)[1]);
    // Mirrors the real engine navigation guard (router/engineNavigation.ts afterEach): only arriving
    // at the home route makes the home preference the device view; any other route leaves it.
    const routes = [
      { path: "/", name: "home", component: { render: () => null } },
      { path: "/settings/devices", name: "settings-devices", component: { render: () => null } },
      { path: "/settings/engines", name: "settings-engines", component: { render: () => null } },
    ];
    const { leaveEngineSession } = await import("/src/services/engineSelection.ts");
    const router = createRouter({ history: createMemoryHistory(), routes });
    // Unconditional, like the real guard: only arriving at the home route makes the home preference
    // the device view, and arriving anywhere else (settings included) reverts it to the builtin view.
    router.afterEach(to => leaveEngineSession(to.name === "home"));
    const pinia = createPinia(), settings = ref(null);
    const app = createApp({ render: () => h("main", [
      h("button", { onClick: () => settings.value.openCreateDevice() }, "添加设备"),
      h(Devices, { ref: settings }),
    ]) });
    app.use(pinia).use(router).use(ElementPlus).use((await import("/src/i18n/index.ts")).i18n).mount("#root");
    window.__deviceRootApp = app;
    window.__selectFixtureEngine = id => engineDirectory.value.select(id);
    window.__navigateFixture = name => router.push({ name });
  });
  const loadFixtureAccount = (user, includeLocal = true, liveSelection = false) => {
    if (!fixtureCatalogues.has(user)) fixtureCatalogues.set(user, []);
    fixtureAccount = user;
    fixtureIncludesBuiltin = includeLocal;
    return page.evaluate(async ({ user, includeLocal, liveSelection }) => {
      const { adoptUserScope, clearUserScope } = await import("/src/utils/userScope.ts");
      const { createEngineDirectoryState } = await import("/src/stores/engineDirectory.ts");
      const { engineDirectory, loadEngineDirectory } = await import("/src/services/engineSelection.ts");
      if (liveSelection) clearUserScope();
      adoptUserScope(user);
      if (liveSelection) {
        await loadEngineDirectory();
        await (await import("/src/stores/app.ts")).useAppStore().loadManagedDevices();
        return;
      }
      const cloud = { owner_user_id: user, connection_id: "cloud-connection", name: "云端引擎", endpoint: "https://cloud.example.com/deployment",
        product_id: "fixture-product", kind: "manual_remote", state: "active", credential_configured: true, configuration_sharing_allowed: true,
        connection_revision: "1", product_auth_version: "1", product_key_version: "1", created_at: "", updated_at: "" };
      // `includeLocal` null: no Engine at all, the way an account looks before any Engine is added.
      const connections = includeLocal === null ? []
        : includeLocal ? [{ ...cloud, connection_id: "fixture-local", name: "桌面引擎", kind: "builtin_local", endpoint: "http://127.0.0.1:9010" }, cloud] : [cloud];
      const directory = createEngineDirectoryState(user, "device-form-fixture", { list: async () => ({ connections }) });
      engineDirectory.value = directory;
      await directory.load();
      await (await import("/src/stores/app.ts")).useAppStore().loadManagedDevices();
    }, { user, includeLocal, liveSelection });
  };
  const selectEngine = id => page.evaluate(id => window.__selectFixtureEngine(id), id);
  const navigate = name => page.evaluate(name => window.__navigateFixture(name), name);
  await loadFixtureAccount(owner);

  const create = page.getByRole("dialog", { name: "添加设备", exact: true });
  const edit = page.getByRole("dialog", { name: "编辑设备", exact: true });
  const test = page.getByRole("dialog", { name: "连接测试", exact: true });
  const start = page.getByRole("dialog", { name: "启动设备 Runtime", exact: true });
  const field = (label, dialog = create) => dialog.getByLabel(label, { exact: true });
  const button = (dialog, name) => dialog.getByRole("button", { name, exact: true });
  const error = (message, dialog = create) => dialog.getByRole("alert").filter({ hasText: message }).waitFor();
  /** Turn an Element Plus checkbox off by clicking what a person clicks, and prove it took. */
  const uncheckBox = async checkbox => {
    const name = (await checkbox.getAttribute("aria-label")) ?? await checkbox.evaluate(el => el.closest("label")?.textContent?.trim());
    await checkbox.locator("xpath=ancestor::label[1]").click();
    assert.equal(await checkbox.isChecked(), false, `"${name}" should be off`);
  };
  const openCreate = () => button(page, "添加设备").click();
  const createTab = name => create.getByRole("tab", { name, exact: true });
  const option = async name => {
    const tab = createTab(name);
    await tab.click();
    assert.equal(await tab.getAttribute("aria-selected"), "true");
  };
  const add = () => button(create, "添加设备").click();
  const save = () => button(edit, "保存更改").click();
  const card = name => page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const deviceAction = async (name, action) => {
    await button(card(name), `${name}：更多操作`).click();
    await page.getByRole("menuitem", { name: action, exact: true }).click();
  };
  /** "Advanced settings" is a disclosure row: closed by default, and it opens to show what it hides. */
  const advanced = async (dialog, open) => {
    const toggle = dialog.getByRole("button", { name: "高级设置", exact: true });
    if ((await toggle.getAttribute("aria-expanded")) !== String(open)) await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), String(open));
  };
  const openEdit = name => deviceAction(name, "编辑设备");
  const dismiss = async (dialog, name = "取消") => { await button(dialog, name).click(); await dialog.waitFor({ state: "hidden" }); };
  const update = () => requests("/update").at(-1);

  // Manual HTTPS has one access token. The public CA and the data directory sit under Advanced settings.
  const manualName = "手工 HTTPS 设备";
  await openCreate();
  await createTab("HTTP(S) 设备").waitFor();
  assert.equal(await create.getByRole("tab").count(), 3);
  assert.equal(await createTab("HTTP(S) 设备").getAttribute("aria-selected"), "true");
  assert.ok(await createTab("通过 SSH 安装").isEnabled());
  assert.ok(await createTab("WebSocket 设备").isEnabled());
  assert.equal(await field("SSH 主机").count(), 0);
  assert.equal(await field("SSH 密码").count(), 0);
  assert.equal(await button(create, "检查 SSH 主机").count(), 0);
  // Basic settings hold only what it takes to reach the device; the rest is under Advanced, closed by default.
  for (const label of ["设备服务地址", "访问令牌"]) {
    assert.ok(await field(label).isVisible(), `manual HTTP(S) exposes ${label} as a basic setting`);
  }
  for (const label of ["数据根目录", "CA 证书（可选）", "设备令牌（可选）", "认证令牌（可选）"]) {
    assert.equal(await field(label).count(), 0, `manual HTTP(S) does not expose ${label} in basic settings`);
  }
  await advanced(create, true);
  for (const label of ["数据根目录", "CA 证书（可选）"]) {
    assert.ok(await field(label).isVisible(), `Advanced settings expose ${label}`);
  }
  await advanced(create, false);
  await field("设备名称").fill(manualName);
  const url = "https://device.example.com:9443";
  await field("设备服务地址").fill("http://device.example.com:9443");
  await field("访问令牌").fill("manual-token");
  await add();
  await error("请输入有效的 HTTPS 设备地址，地址中不要包含凭据、查询参数或片段。");
  await field("设备服务地址").fill(url);
  await add();
  await error("请填写数据目录");
  // An error that points at a hidden field opens the section holding it, so the field can be found.
  await advanced(create, true);
  await field("数据根目录").fill(" /srv/anywhere-code-data ");
  await field("CA 证书（可选）").fill("证".repeat(22000));
  await add();
  await error("CA 证书不能超过 64 KiB。");
  await field("CA 证书（可选）").fill(ca);
  failNextList = true;
  await add();
  await error("设备已添加，但未能刷新设备列表");
  const created = requests("/create")[0];
  assert.deepEqual(created, { type: "http", device_id: created.device_id, name: manualName, description: "", enabled: true,
    base_url: url, config: { root_path: "/srv/anywhere-code-data" }, tls_ca_pem: ca, device_token: "manual-token" });
  await dismiss(create, "刷新设备列表");
  assert.equal(requests("/create").length, 1, "catalogue refresh must not create the device again");
  await openEdit(manualName);
  assert.equal(await field("设备服务地址", edit).inputValue(), url);
  // The token is write-only: the saved one is never echoed back, and the field is blank on open.
  assert.equal(await field("访问令牌", edit).inputValue(), "");
  await advanced(edit, true);
  assert.equal(await field("CA 证书（可选）", edit).inputValue(), ca);
  await field("数据根目录", edit).fill("/srv/new-data");
  await save();
  await edit.waitFor({ state: "hidden" });
  assert.equal("headers" in update(), false);
  assert.equal("device_token" in update(), false);
  assert.deepEqual(update().config, { root_path: "/srv/new-data" });
  await openEdit(manualName);
  await field("设备服务地址", edit).fill("https://other.example.com:9443");
  await advanced(edit, true);
  await field("CA 证书（可选）", edit).fill("");
  const updateCount = requests("/update").length;
  await save();
  await error("地址或 CA 已更改，请重新填写访问令牌", edit);
  assert.equal(requests("/update").length, updateCount);
  await field("访问令牌", edit).fill("replacement-token");
  await save();
  await edit.waitFor({ state: "hidden" });
  assert.equal(update().device_id, created.device_id);
  assert.equal(update().base_url, "https://other.example.com:9443");
  assert.equal(update().tls_ca_pem, null);
  assert.equal(update().device_token, "replacement-token");
  assert.equal("headers" in update(), false);
  await openEdit(manualName);
  assert.equal(await field("访问令牌", edit).inputValue(), "");
  await dismiss(edit);

  // A saved plain HTTP device stays editable when its address is unchanged.
  const legacy = { id: "legacy-http", device_id: "legacy-http", name: "历史 HTTP 设备", type: "http", enabled: true,
    base_url: "http://legacy.example.com:9400", config: { root_path: "/srv/legacy" }, headers_configured: true };
  rows.push(legacy);
  await loadFixtureAccount(owner);
  await card(legacy.name).getByText("HTTP 设备", { exact: true }).waitFor();
  await openEdit(legacy.name);
  assert.equal(await field("设备服务地址", edit).inputValue(), legacy.base_url);
  assert.equal(await field("CA 证书（可选）", edit).count(), 0);
  assert.equal(await field("访问令牌", edit).count(), 0);
  await field("设备名称", edit).fill("历史设备已改名");
  await field("数据根目录", edit).fill("/srv/legacy-renamed");
  await dismiss(edit, "保存更改");
  assert.equal(update().name, "历史设备已改名");
  assert.equal(update().base_url, "http://legacy.example.com:9400");
  assert.deepEqual(update().config, { root_path: "/srv/legacy-renamed" });
  assert.equal("device_token" in update(), false);
  assert.equal("headers" in update(), false);
  await openEdit(legacy.name);
  await field("设备服务地址", edit).fill("http://different.example.com:9400");
  const legacyUpdates = requests("/update").length;
  await save();
  await error("请输入有效的 HTTPS 设备地址", edit);
  assert.equal(requests("/update").length, legacyUpdates);
  await dismiss(edit);

  // A WebSocket device belongs to an Engine. The form offers the configured Engines to choose from and never
  // asks for an address or a product, so a device cannot be created here without one.
  const wsName = "WebSocket 测试设备", endpoint = `dep_${"a".repeat(32)}`, wsRoot = "C:/data/scratch/../anywhere/";
  await loadFixtureAccount(owner, null);
  assert.equal(await page.evaluate(async () => (await import("/src/services/engineSelection.ts")).currentEngine.value?.connection_id), undefined);
  await openCreate();
  await option("WebSocket 设备");
  assert.equal(await field("SSH 主机").count(), 0);
  for (const label of ["云端引擎地址", "产品编号"]) assert.equal(await field(label).count(), 0, `${label} is not typed in: the chosen Engine supplies it`);
  await create.locator(".ws-engine-select").waitFor();
  assert.ok(await field("Endpoint").isVisible());
  await field("设备名称").fill(wsName);
  // Without an Engine to attach to, the device cannot be added, and the way to fix that is offered.
  await field("Endpoint").fill(endpoint);
  await field("设备令牌").fill("fixture-token-create");
  await advanced(create, true);
  await field("数据根目录").fill(wsRoot);
  const wsCreatesBefore = requests("/create").length;
  await add();
  await error("请选择这台设备所属的引擎。");
  await create.getByText("还没有可用的引擎。", { exact: false }).waitFor();
  await create.getByRole("link", { name: "去添加引擎" }).waitFor();
  assert.equal(requests("/create").length, wsCreatesBefore, "a WebSocket device is never created without an Engine");
  await dismiss(create);

  // The device this section follows was issued by another Engine. It is already in the catalogue, the way a
  // device issued elsewhere is: it arrives registered, not through this form.
  // The cloud Engine that issued it does not reach it here, so its endpoint is known but has no token to
  // answer with: a check of it fails as unreachable, whichever Engine is asked.
  wsCheckReachable.set(endpoint, "cloud-connection");
  rows.push({ id: "ws-row-foreign", device_id: "wsforeign0001", name: wsName, description: "", type: "ws", enabled: true,
    ws: { engine_url: "https://cloud.example.com/deployment", product_id: "fixture-product", endpoint },
    config: { root_path: win32.normalize(wsRoot) }, headers_configured: false, device_token_configured: true,
    created_at: "2026-04-02T08:00:00.000Z", updated_at: "2026-04-02T08:00:00.000Z" });
  await loadFixtureAccount(owner, false);
  // Arriving on device settings after this device was registered is a catalogue load followed by a status read,
  // which is what the store's own entry does. `loadFixtureAccount` only reloads the catalogue, so the page has
  // not read anything yet; read once the way the real page does, then the device has a state.
  await page.evaluate(async () => (await import("/src/caches/devices.ts")).refreshDeviceStatus({ force: true }));

  const wsCard = card(wsName);
  await wsCard.waitFor();
  // Device settings read every device from the Engine that answers for it, in one request that names a view per
  // device. This device was issued by the cloud Engine, so the cloud Engine answers for it: it has a real state
  // here and is not reduced to the name of its owner. (The fixture's cloud Engine cannot reach it yet, so the
  // state is offline — which is a state, not a shrug.)
  await wsCard.getByText("离线", { exact: true }).waitFor();
  assert.equal(await wsCard.getByText("属于 云端引擎", { exact: true }).count(), 0, "a readable device shows its state, not an owner label");
  assert.equal(await wsCard.locator(".device-engine-name").innerText(), "云端引擎", "the card still names the Engine that issued it");
  const statusReads = requests("/status");
  const latest = statusReads.at(-1);
  assert.ok(Array.isArray(latest?.devices), "device settings read one request naming a view per device");
  assert.deepEqual(latest.devices.find(view => view.device_id === "wsforeign0001"), { device_id: "wsforeign0001", connection_id: "cloud-connection" });
  // Testing it addresses its own Engine, never another one.
  await button(wsCard, `${wsName}：更多操作`).click();
  const engineSettings = page.getByRole("menuitem", { name: "前往引擎设置", exact: true });
  assert.equal(await engineSettings.count(), 0, "a readable device offers no Engine detour");
  await page.getByRole("menuitem", { name: "测试连接", exact: true }).waitFor();
  await button(wsCard, `${wsName}：更多操作`).click();
  await page.getByRole("menuitem", { name: "测试连接", exact: true }).waitFor({ state: "hidden" });
  assert.deepEqual(testCalls(), []);
  // Selecting the owning engine as the home preference changes nothing on this page: which Engine answers for a
  // device follows from the device, not from the home preference, so no read is issued.
  const probesBeforeSelection = requests("/status").length;
  await selectEngine("cloud-connection");
  assert.equal(await page.evaluate(async () => (await import("/src/services/engineSelection.ts")).homeEngine.value?.connection_id), "cloud-connection");
  // This fixture directory has no builtin connection, so the page's own view resolves to no engine at all rather
  // than following the home preference.
  assert.equal(await page.evaluate(async () => (await import("/src/services/engineSelection.ts")).currentEngine.value?.connection_id), undefined);
  await wsCard.getByText("离线", { exact: true }).waitFor();
  assert.equal(requests("/status").length, probesBeforeSelection, "the home preference does not re-read the device view");
  assert.equal(await wsCard.locator(".is-online").count(), 0);
  // The Engine reaches the device now: the next read shows it online, with no page in between.
  wsTestOk = true;
  await page.evaluate(async () => (await import("/src/caches/devices.ts")).refreshDeviceStatus({ force: true }));
  await wsCard.locator(".is-online").waitFor();
  wsTestOk = false;
  await page.evaluate(async () => (await import("/src/caches/devices.ts")).refreshDeviceStatus({ force: true }));
  await wsCard.getByText("离线", { exact: true }).waitFor();

  // The editor keeps a foreign WS device editable: the write-only token, the opaque upstream error,
  // and the saved root all behave the same regardless of which engine issued the endpoint.
  await openEdit(wsName);
  await advanced(edit, true);
  assert.equal(await field("数据根目录", edit).inputValue(), win32.normalize(wsRoot));
  // The Engine is named, not typed: an edited device keeps the Engine it was issued by.
  assert.equal(await field("云端引擎地址", edit).count(), 0);
  assert.equal(await field("产品编号", edit).count(), 0);
  assert.equal(await field("所属引擎", edit).inputValue(), "云端引擎");
  assert.equal(await field("设备令牌", edit).inputValue(), "");
  await field("设备令牌", edit).fill("fixture-token-replacement");
  denyNextWsUpdate = true;
  await save();
  await error("保存失败，请重试", edit);
  assert.equal(await edit.getByText("fixture-token-replacement", { exact: false }).count(), 0);
  await dismiss(edit, "保存更改");
  assert.equal(update().device_token, "fixture-token-replacement");
  assert.deepEqual(testCalls(), []);

  // A WS device issued by the builtin engine itself is probed in this view: its own presence and
  // an explicit test, with the builtin connection captured on both reads.
  const ownedName = "内置引擎 WebSocket 设备", ownedRoot = "/srv/builtin-ws", ownedEndpoint = `dep_${"b".repeat(32)}`;
  wsCheckReachable.set(ownedEndpoint, builtinEngineId); wsCheckTokens.set(ownedEndpoint, "fixture-token-owned");
  await loadFixtureAccount(owner);
  await openCreate();
  await option("WebSocket 设备");
  await field("设备名称").fill(ownedName);
  // The Engine is chosen, not typed. Its address and product follow from the choice.
  const chooseEngine = async name => {
    await create.locator(".ws-engine-select .el-select__wrapper").click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  await chooseEngine("桌面引擎");
  assert.equal(await field("云端引擎地址").count(), 0);
  assert.equal(await field("产品编号").count(), 0);
  await field("Endpoint").fill("dep_short");
  await field("设备令牌").fill("fixture-token-owned");
  await advanced(create, true);
  await field("数据根目录").fill(ownedRoot);
  await add();
  await error("请输入以 dep_ 开头的完整 Endpoint。");
  // Once the Engine, the endpoint and the token are all there, the Engine is asked right away. A token the
  // device does not accept is reported under the token, with what to check, before anything is saved.
  await field("Endpoint").fill(ownedEndpoint);
  await field("设备令牌").fill("wrong-token");
  const refused = create.getByRole("alert").filter({ hasText: "引擎连不上这台设备。" });
  await refused.waitFor();
  assert.equal(requests("/create").length, wsCreatesBefore, "a check saves nothing");
  assert.deepEqual(requests("/ws-check").at(-1), { connection_id: builtinEngineId, device_endpoint: ownedEndpoint, device_token: "wrong-token", root_path: ownedRoot });
  // Editing a field clears the result at once, so an old answer is never shown over new settings.
  await field("设备令牌").fill("");
  assert.equal(await create.locator(".ws-check-result").count(), 0);
  await field("设备令牌").fill("fixture-token-owned");
  await create.locator(".ws-check-result.is-ok").filter({ hasText: "已连接到这台设备 (build-01 · linux · x86_64)" }).waitFor();
  await field("数据根目录").fill("~/.anywhere");
  await add();
  await error("请输入设备上的绝对路径。");
  await field("数据根目录").fill(ownedRoot);
  // The reply is lost after the device was saved. The same request is retried, and nothing is created twice.
  abortNextCreateReply = true;
  await add();
  await error("未能确认设备是否已添加");
  const ownedRow = rows.at(-1), ownedWrite = requests("/create").at(-1);
  assert.deepEqual(ownedWrite, { name: ownedName, description: "", type: "ws", enabled: true, device_id: ownedRow.device_id,
    ws: { engine_url: builtinEngineUrl, product_id: "fixture-product", endpoint: ownedEndpoint },
    config: { root_path: ownedRoot }, device_token: "fixture-token-owned" });
  const failedOwnedList = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices" && response.status() === 503);
  failNextList = true;
  await button(create, "重试").click();
  await failedOwnedList;
  await error("未能确认设备是否已添加");
  assert.deepEqual(requests("/create").at(-1), ownedWrite, "the retry repeats the same request");
  assert.equal(await field("设备令牌").inputValue(), "", "the token is write-only and never echoed");
  await dismiss(create, "重试");
  assert.equal(rows.filter(row => row.name === ownedName).length, 1, "a lost reply must not create the device twice");
  const owned = card(ownedName);
  await owned.getByText("离线", { exact: true }).waitFor();
  assert.equal(await owned.locator(".is-online").count(), 0);
  // Editing it checks the endpoint and token with the Engine as they are typed, the same as creating one:
  // a changed token that the device does not accept is reported before it is saved, not after.
  const updatesBeforeEdit = requests("/update").length;
  await openEdit(ownedName);
  await advanced(edit, true);
  assert.equal(await field("所属引擎", edit).inputValue(), "桌面引擎");
  await field("设备令牌", edit).fill("wrong-token");
  await edit.getByRole("alert").filter({ hasText: "引擎连不上这台设备。" }).waitFor();
  assert.deepEqual(requests("/ws-check").at(-1), { connection_id: builtinEngineId, device_endpoint: ownedEndpoint,
    device_token: "wrong-token", root_path: ownedRoot });
  // Clearing the field keeps the saved token, so there is nothing to check and nothing to report.
  await field("设备令牌", edit).fill("");
  assert.equal(await edit.locator(".ws-check-result").count(), 0);
  await field("设备令牌", edit).fill("fixture-token-owned");
  await edit.locator(".ws-check-result.is-ok").filter({ hasText: "已连接到这台设备 (build-01 · linux · x86_64)" }).waitFor();
  await dismiss(edit);
  assert.equal(requests("/update").length, updatesBeforeEdit, "checking a device never saves it");
  // Every WS card names its issuing engine. For this device that is the builtin connection itself.
  assert.equal(await owned.locator(".device-engine-name").innerText(), "桌面引擎");
  assert.equal(await owned.getByText("属于 桌面引擎", { exact: true }).count(), 0, "the builtin's own device is probed, not reduced to an owner label");
  // The cloud Engine's device sits in the same catalogue with its own state. Both are offline for now: the
  // fixture reaches neither device until `wsTestOk`, which is the cloud device's state as much as the builtin's.
  await wsCard.getByText("离线", { exact: true }).waitFor();
  const ownedOffline = owned.getByText("离线", { exact: true });
  await deviceAction(ownedName, "测试连接");
  await test.getByText("已注册的设备离线或不可达。", { exact: true }).waitFor();
  assert.deepEqual(testCalls().at(-1), { id: ownedRow.id, connection_id: builtinEngineId });
  await dismiss(test, "完成");
  wsTestOk = true;
  let releaseWsStatus;
  wsStatusBarrier = new Promise(resolve => { releaseWsStatus = resolve; });
  const statusAfterOk = page.waitForRequest(request => new URL(request.url()).pathname === "/api/devices/status"
    && request.method() === "POST");
  await deviceAction(ownedName, "测试连接");
  await test.getByText("已连通", { exact: true }).waitFor();
  // A successful test result alone is not an online card: only a fresh status read may publish presence.
  assert.equal(await owned.locator(".is-online").count(), 0);
  assert.equal(await ownedOffline.count(), 1);
  // The page's own re-read names a view per device: each WS device by the Engine that issued it, the rest by
  // the Engine the page is on.
  const reread = (await statusAfterOk).postDataJSON();
  assert.deepEqual(reread.devices.find(view => view.device_id === ownedRow.device_id), { device_id: ownedRow.device_id, connection_id: builtinEngineId });
  releaseWsStatus();
  wsStatusBarrier = undefined;
  await dismiss(test, "完成");
  await owned.locator(".is-online").waitFor();
  await ownedOffline.waitFor({ state: "hidden" });
  // The fixture reaches both devices now, so both read online from their own Engines in the same request.
  await wsCard.locator(".is-online").waitFor();
  assert.equal(await wsCard.locator(".device-engine-name").innerText(), "云端引擎");
  wsTestOk = false;
  await page.evaluate(async () => (await import("/src/caches/devices.ts")).refreshDeviceStatus({ force: true }));
  await ownedOffline.waitFor();
  await owned.locator(".is-online").waitFor({ state: "hidden" });

  // Preflight sends only the captured public draft. The installation is bound to the builtin
  // connection's directory generation, not to the home preference: switching the preferred engine
  // leaves a pending reply valid, while a replaced directory invalidates it.
  await loadFixtureAccount(owner);
  const installName = "通过 SSH 安装的测试机";
  const createsBeforeInstall = requests("/create").length;
  const check = () => button(create, "检查 SSH 主机").click();
  const confirmInstall = button(create, "安装 Runtime");
  const confirm = () => confirmInstall.click();
  const waitRequest = suffix => page.waitForRequest(request => new URL(request.url()).pathname === `/api/devices/https-install${suffix}`);
  const waitReply = suffix => page.waitForResponse(response => new URL(response.url()).pathname === `/api/devices/https-install${suffix}`);
  const beginInstall = async name => {
    await openCreate();
    await option("通过 SSH 安装");
    await field("设备名称").fill(name);
    await field("SSH 主机").fill("SERVER.example.com");
    await field("SSH 用户名").fill("operator");
  };
  const installAdvanced = button(create, "高级设置");
  const sshPort = field("SSH 端口"), httpsPort = field("HTTPS 端口"), installRoot = field("数据根目录");
  const expectInstallAdvancedVisible = async visible => {
    for (const input of [sshPort, httpsPort, installRoot]) {
      await input.waitFor({ state: visible ? "visible" : "hidden" });
    }
  };
  await page.setViewportSize({ width: 280, height: 720 });
  await beginInstall(installName);
  await create.getByText(/通过 SSH 在目标机上安装 Runtime.*开机自启默认关闭。/).waitFor();
  // What the target must be is said before anything is typed. Root is not refused here: it is met with the
  // offer to create a dedicated account.
  await create.getByText(/目标机需运行带 glibc 的 Linux x64。用 root 登录时，Anywhere 会引导你创建一个专用账号。/).waitFor();
  assert.equal(await create.getByText(/linger|持久登记目录|开机时启动/).count(), 0);
  assert.equal(await field("设备服务地址").count(), 0);
  assert.equal(await field("CA 证书（可选）").count(), 0);
  assert.equal(await field("SSH 密码").count(), 0);
  // The installation is a sequence of steps. Filling in the target is the first; an ordinary account then
  // verifies the fingerprint and installs, and finishes once the Runtime is saved.
  const stepLabels = () => create.locator(".install-steps .install-step-label").allInnerTexts();
  const currentStep = () => create.locator(".install-steps .install-step[aria-current=\"step\"] .install-step-label").innerText();
  const passedSteps = () => create.locator(".install-steps .install-step.is-passed:not(.is-current) .install-step-label").allInnerTexts();
  const expectSteps = async (labels, current, passed = []) => {
    assert.deepEqual(await stepLabels(), labels);
    assert.equal(await currentStep(), current);
    assert.deepEqual(await passedSteps(), passed);
  };
  await expectSteps(["填写信息", "核对并安装", "完成"], "填写信息");
  assert.equal(await button(create, "上一步").count(), 0, "the first step has nothing to go back to");
  assert.equal(await button(create, "安装 Runtime").count(), 0, "nothing can be installed before the host is verified");
  await installAdvanced.waitFor();
  await expectInstallAdvancedVisible(false);
  await installAdvanced.click();
  await expectInstallAdvancedVisible(true);
  assert.equal(await sshPort.inputValue(), "22");
  assert.equal(await httpsPort.inputValue(), "9443");
  assert.equal(await installRoot.inputValue(), "~/.anywhere-code/device-ws");
  // The installation's own hint under the data directory. (The general "what is stored here" hint belongs to
  // the local and legacy HTTP forms, which is where the commit that split the old sentence moved it.)
  await create.getByText("目录不存在时 Anywhere 会自动创建。", { exact: true }).waitFor();
  assert.ok(await create.locator(".el-dialog__body").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.setViewportSize({ width: 1000, height: 820 });
  for (const value of ["SERVER.example.com:2222", "operator@SERVER.example.com", "https://SERVER.example.com"]) {
    await field("SSH 主机").fill(value);
    await check();
    await error("SSH 主机只填 IP 或域名");
    assert.equal(checks().length, 0);
  }
  await field("SSH 主机").fill("SERVER.example.com");
  await expectSteps(["填写信息", "核对并安装", "完成"], "填写信息");
  await field("SSH 用户名").fill("operator@example.com");
  await check();
  await error("请填写目标机的 SSH 登录用户名");
  assert.equal(checks().length, 0);
  await field("SSH 用户名").fill("operator");
  for (const [input, invalid, restored, message] of [
    [sshPort, "65536", "22", "请输入 1–65535 之间的 SSH 端口"],
    [httpsPort, "65536", "9443", "请输入 1–65535 之间的 HTTPS 端口"],
    [installRoot, "~/folder/..", "~/.anywhere-code/device-ws", "请输入 Linux 绝对路径或主目录下的子目录"],
  ]) {
    await input.fill(invalid);
    await installAdvanced.click();
    await expectInstallAdvancedVisible(false);
    await check();
    await error(message);
    await expectInstallAdvancedVisible(true);
    assert.equal(await input.inputValue(), invalid);
    assert.equal(checks().length, 0);
    await input.fill(restored);
  }
  await installAdvanced.click();
  await expectInstallAdvancedVisible(false);
  let release;
  checkBarrier = new Promise(resolve => { release = resolve; });
  let requested = waitRequest("/check-host");
  await check();
  await requested;
  // The home preference is not an input of the builtin device view: A → B → A leaves the draft intact.
  await selectEngine("cloud-connection");
  await selectEngine("fixture-local");
  assert.equal(await create.getByRole("alert").count(), 0, "the home preference cannot invalidate a builtin-view installation");
  assert.equal(await field("SSH 主机").inputValue(), "SERVER.example.com", "the draft survives a home preference change");
  // A new directory generation for the same account is what the installation is bound to.
  await loadFixtureAccount(owner);
  await error("所选引擎已变更");
  assert.equal(await create.isVisible(), true, "the engine changed, not the account: the editor stays open");
  let replied = waitReply("/check-host");
  release();
  checkBarrier = undefined;
  await replied;
  assert.equal(await create.getByText(fingerprint, { exact: true }).count(), 0);
  assert.equal(await field("SSH 密码").count(), 0);
  assert.equal(installs().length, 0);

  failNextCheck = true;
  await check();
  await error("无法检查 SSH 主机");
  const unavailableCheck = checks().at(-1);
  nextCheckFailure = { status: 400, code: "INVALID_ARGUMENT", error: "Opaque invalid settings", retryable: false };
  await check();
  await error("安装设置格式有误");
  const rejectedCheck = checks().at(-1);
  nextCheckFailure = { status: 502, code: "HTTPS_INSTALL_INVALID_RECEIPT", error: "Opaque host check result", retryable: true };
  await check();
  await error("无法检查 SSH 主机");
  const invalidReceiptCheck = checks().at(-1);
  assert.equal(await field("SSH 密码").count(), 0);
  await check();
  await create.getByText(fingerprint, { exact: true }).waitFor();
  // A checked host moves the wizard on: the first step is behind, the fingerprint is there to be verified, and
  // the primary action is now the installation. Back is the way to change anything.
  await expectSteps(["填写信息", "核对并安装", "完成"], "核对并安装", ["填写信息"]);
  assert.equal(await button(create, "检查 SSH 主机").count(), 0, "a verified host is not checked again from the primary button");
  assert.equal(await button(create, "上一步").count(), 1);
  await create.getByText("用于验证的引擎：桌面引擎", { exact: true }).waitFor();
  assert.equal(await create.locator(".install-step-announce").innerText(), "第 2 步，共 3 步：核对并安装");
  const latestCheck = checks().at(-1);
  assert.notEqual(latestCheck.request_id, checks()[0].request_id);
  assert.deepEqual(latestCheck, { connection_id: "fixture-local", request_id: latestCheck.request_id, name: installName,
    ssh: { host: "server.example.com", port: 22, username: "operator" }, https_port: 9443, root_path: "~/.anywhere-code/device-ws" });
  assert.deepEqual(unavailableCheck, latestCheck);
  assert.deepEqual(rejectedCheck, latestCheck);
  assert.deepEqual(invalidReceiptCheck, latestCheck);
  assert.equal(await confirmInstall.count(), 1);
  assert.equal(await confirmInstall.isDisabled(), true);
  // "Remember the password" is on by default. This run types the password for every action on purpose, each one
  // checked on its own, so it is turned off here; keeping the password is covered further down, on its own.
  const installRemember = create.getByRole("checkbox", { name: "记住密码 30 分钟", exact: true });
  assert.equal(await installRemember.isChecked(), true, "remembering the password is on by default");
  // Element Plus draws the checkbox as a styled box beside a zero-sized native input, so Playwright's own
  // uncheck() cannot reach the input here. Click the visible label, the way a person does, and check the result.
  await uncheckBox(installRemember);
  await field("SSH 密码").fill("one-time fixture password");
  await field("SSH 密码").press("Enter");
  assert.equal(installs().length, 0, "typing a password cannot implicitly confirm the host");
  expireNextInstall = true;
  await confirm();
  await error("主机确认已过期");
  assert.equal(await field("SSH 密码").count(), 0);
  await check();
  await create.getByText(fingerprint, { exact: true }).waitFor();
  assert.deepEqual(checks().at(-1), latestCheck, "expiry keeps the install request identity");
  assert.equal(await field("SSH 密码").inputValue(), "");
  await field("SSH 密码").fill("one-time fixture password");
  abortNextInstallReply = true;
  await confirm();
  await error("无法完成安装，请检查设备设置后重试。");
  assert.equal(receipts.size, 1);
  failNextList = true;
  await confirm();
  await error("设备已添加，但未能刷新设备列表");
  assert.deepEqual(installs().at(-1), installs().at(-2), "unknown outcomes retry the same confirmed installation");
  assert.equal(installs().at(-1).request_id, latestCheck.request_id);
  assert.equal(await field("SSH 密码").count(), 0);
  await dismiss(create, "刷新设备列表");
  assert.equal(installs().length, 3, "catalogue retry never sends an installation request");
  assert.equal(rows.filter(row => row.name === installName).length, 1);
  assert.equal(requests("/create").length, createsBeforeInstall, "installation creates its own catalogue entry, never through /create");
  const installedRow = rows.find(row => row.name === installName);
  const installed = card(installName);
  const manual = card(manualName);
  const installedAvailable = installed.getByText("Runtime 可用", { exact: true });
  const installedUnavailable = installed.getByText("未连通", { exact: true });
  const recheck = () => deviceAction(installName, "重新检查");
  // Start, stop and update are the card's one primary action: a button on the card itself, never in the menu.
  const openStart = () => button(installed, "检查启动").click();
  const openStop = () => button(installed, "停止 Runtime").click();
  const expectDeviceMenu = async (name, present, absent = []) => {
    const label = `${name}：更多操作`;
    const more = button(card(name), label);
    const menu = page.getByRole("menu", { name: label, exact: true });
    const menuItem = name => menu.getByRole("menuitem", { name, exact: true });
    await more.click();
    await menuItem("编辑设备").waitFor();
    for (const action of present) {
      await menuItem(action).waitFor();
      assert.ok(await menuItem(action).isEnabled(), `${action} is enabled for ${name}`);
    }
    for (const action of absent) assert.equal(await menuItem(action).count(), 0, `${action} is not available for ${name}`);
    await more.click();
    await menuItem("编辑设备").waitFor({ state: "hidden" });
  };
  const startRuntime = "检查启动", stopRuntime = "停止 Runtime", updateRuntime = "更新 Runtime";
  // The card's start button is "check and start"; inside the dialog the same action is submitted as "start".
  const startDialogSubmit = "启动";
  const runtimeActions = [startRuntime, stopRuntime, updateRuntime];
  const checkAndUpdate = "检查并更新";
  const enableAutostart = "开启开机自启", disableAutostart = "关闭开机自启";
  const menuActions = ["重新检查", "复制连接信息"];
  const installedMenu = (present = menuActions, absent) => expectDeviceMenu(installName, present, [...runtimeActions, ...(absent ?? [])]);
  const autostartOff = installed.getByText("已关闭", { exact: true });
  const autostartOn = installed.getByText("已开启", { exact: true });
  const bootSettingsLabel = "开机自启（上次设置）";
  await page.getByText("已保存 SSH 管理记录。可在设备卡片启动 Runtime。", { exact: true }).waitFor();
  await installed.getByText("HTTPS 设备", { exact: true }).waitFor();
  await installed.getByText(installedRow.base_url, { exact: true }).waitFor();
  await installedUnavailable.waitFor();
  await installed.getByText(bootSettingsLabel, { exact: true }).waitFor();
  await autostartOff.waitFor();
  assert.equal(await installed.getByText(/待启动|已停止|未安装/).count(), 0, "the card only reports HTTPS reachability");
  assert.deepEqual(receipts.get(latestCheck.request_id), { id: installedRow.id, device_id: installedRow.device_id, created: true });
  assert.deepEqual(startChecks(), [], "installation never opens a start check");
  assert.deepEqual(starts(), [], "installation never starts the Runtime");
  for (const action of ["测试连接", "更新 Runtime", "重新检查", "连接", "安装并测试", "断开连接", "忘记这个密码"]) {
    assert.equal(await button(installed, action).count(), 0, `${action} is not a standalone card button for an installed Runtime that is not running`);
  }
  // An unreachable Runtime offers check-and-start, never an upgrade: it may not be installed at all.
  assert.equal(await button(installed, startRuntime).count(), 1);
  assert.equal(await button(installed, updateRuntime).count(), 0, "an unreachable Runtime is never offered an upgrade");
  assert.equal(await button(installed, stopRuntime).count(), 0, "start and stop are opposites and never appear together");
  await installedMenu(["在 Anywhere 中停用", "删除设备"]);
  await deviceAction(installName, "在 Anywhere 中停用");
  await installed.getByText("已停用", { exact: true }).waitFor();
  assert.deepEqual(update(), { id: installedRow.id, enabled: false });
  await autostartOff.waitFor();
  // A disabled entry cannot be managed, so it offers no primary action at all.
  for (const action of runtimeActions) assert.equal(await button(installed, action).count(), 0, `${action} is not offered for a disabled entry`);
  await installedMenu(["在 Anywhere 中启用"]);
  await deviceAction(installName, "在 Anywhere 中启用");
  await installedUnavailable.waitFor();
  assert.deepEqual(update(), { id: installedRow.id, enabled: true });
  assert.deepEqual(startChecks(), []);
  assert.deepEqual(starts(), [], "disabling and enabling only changes the Anywhere entry");
  const testsBeforeStart = testCalls();

  httpsStatusCodes.set(installedRow.device_id, "ENGINE_CONTEXT_REQUIRED");
  await recheck();
  await installed.getByText("状态未知", { exact: true }).waitFor();
  await installedMenu();
  httpsStatusCodes.set(installedRow.device_id, "DEVICE_TLS_VERIFICATION_FAILED");
  await recheck();
  await installedUnavailable.waitFor();
  await installedMenu();
  httpsStatusCodes.delete(installedRow.device_id);
  httpsStatusCodes.set(created.device_id, "HTTPS_DEVICE_UNREACHABLE");
  await recheck();
  await manual.getByText("离线", { exact: true }).waitFor();
  assert.equal(await button(manual, "启动").count(), 0);
  assert.equal(await button(installed, "测试连接").count(), 0);
  assert.equal(await installedUnavailable.isVisible(), true);
  assert.deepEqual(reinstalls(), [], "a non-reachable Runtime does not imply a missing installation");

  // Saved SSH management settings trigger a host check on open, then one explicit password submission.
  const checkedHost = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-start/check-host");
  await openStart();
  const hostReply = await (await checkedHost).json();
  const startPassword = field("SSH 密码", start);
  await startPassword.waitFor();
  assert.deepEqual(startChecks(), [{ id: installedRow.id, connection_id: "fixture-local", expected_connection_revision: "1",
    expected_updated_at: installedRow.updated_at }]);
  await start.getByText("operator@server.example.com:22", { exact: true }).waitFor();
  assert.equal(await field("SSH 用户名", start).count(), 0);
  // The password can be kept for a while so it need not be typed again for every action. It is on by default.
  const startRemember = start.getByRole("checkbox", { name: "记住密码 30 分钟", exact: true });
  assert.equal(await startRemember.isChecked(), true);
  assert.equal(hostReply.password_remembered, undefined, "nothing is remembered before the first password is sent");
  // The rest of this run types the password for every action on purpose, each one checked on its own, so the
  // box is cleared here. Keeping the password is covered further down, on its own.
  await uncheckBox(startRemember);
  assert.equal(await startPassword.inputValue(), "");
  assert.ok(await button(start, "启动").isDisabled());
  const oneTimePassword = "one-time runtime start password";
  await startPassword.fill(oneTimePassword);
  await startPassword.press("Enter");
  assert.deepEqual(starts(), [], "entering the SSH password cannot start the Runtime");

  // Defer the fresh HTTPS probe independently of the start acknowledgement.
  let releaseHttpsStatus;
  httpsStatusBarrier = new Promise(resolve => { releaseHttpsStatus = resolve; });
  try {
    const statusAfterStart = page.waitForRequest(request => new URL(request.url()).pathname === "/api/devices/status");
    await button(start, "启动").click();
    const statusAfterStartBody = (await statusAfterStart).postDataJSON();
    assert.ok(Array.isArray(statusAfterStartBody.devices), "the page's re-read names a view per device");
    assert.deepEqual(statusAfterStartBody.devices.find(view => view.device_id === installedRow.device_id),
      { device_id: installedRow.device_id, connection_id: "fixture-local" }, "the HTTPS device is read from the embedded Engine's view");
    for (const view of statusAfterStartBody.devices) {
      const row = rows.find(row => row.device_id === view.device_id);
      if (row && row.type !== "ws") assert.equal(view.connection_id, "fixture-local", `${view.device_id} is the embedded Engine's to answer`);
    }
    assert.deepEqual(starts(), [{ id: installedRow.id, connection_id: "fixture-local",
      confirmation_id: hostReply.confirmation_id, password: oneTimePassword, remember_password: false }]);
    assert.equal(remembersPassword("server.example.com", 22, "operator"), false, "an unticked box keeps nothing");
    await page.getByText("Runtime 已启动并通过 HTTPS 验证。", { exact: true }).waitFor();
    await installedUnavailable.waitFor();
    assert.equal(await installedAvailable.count(), 0, "an SSH start acknowledgement is not an online HTTPS status");
    httpsStatusCodes.delete(created.device_id);
  } finally {
    releaseHttpsStatus();
    httpsStatusBarrier = undefined;
  }
  await start.waitFor({ state: "hidden" });
  await installedAvailable.waitFor();
  await autostartOff.waitFor();
  await installedMenu();
  assert.equal(starts().length, 1);
  assert.equal(installs().length, 3, "starting an existing Runtime must never reinstall it");
  assert.deepEqual(testCalls(), testsBeforeStart, "SSH start and HTTPS status never use the connection-test endpoint");

  // Manual HTTPS retains the dedicated test dialog and its scoped TLS / reachability diagnostics.
  await manual.getByText("HTTPS 设备", { exact: true }).waitFor();
  for (const [code, message] of [
    ["DEVICE_TLS_VERIFICATION_FAILED", "所选引擎无法验证设备的 TLS 证书"],
    ["HTTPS_DEVICE_UNREACHABLE", "所选引擎无法连接 HTTPS 设备"],
    [incompatibleProtocol, protocolMessage],
  ]) {
    httpsTestCode = code;
    await deviceAction(manualName, "测试连接");
    await test.getByText(message, { exact: false }).waitFor();
    assert.equal(await test.getByText("opaque HTTPS diagnosis", { exact: false }).count(), 0);
    await dismiss(test, "完成");
  }
  httpsTestCode = undefined;
  await deviceAction(manualName, "测试连接");
  await test.getByText("已连通", { exact: true }).waitFor();
  await dismiss(test, "完成");

  const oldRuntime = { ...installedRow, id: "historical-install", device_id: "historical12", name: "历史安装设备",
    https_runtime_mode: undefined, https_autostart: undefined,
    base_url: "https://old-runtime.example.com:9443", ssh_management: undefined, updated_at: "2026-04-01T09:00:00.000Z" };
  const unpairedRuntime = { ...installedRow, id: "unpaired-install", device_id: "unpaired1234", name: "未配对的手动安装设备",
    base_url: "https://unpaired-runtime.example.com:9443", ssh_management: undefined };
  rows.push(oldRuntime, unpairedRuntime);
  await loadFixtureAccount(owner);
  const beforeHistorical = [startChecks().length, starts().length];
  for (const [code, oldLabel, unpairedLabel = oldLabel] of [
    [undefined, "Runtime 可用"], ["HTTPS_DEVICE_UNREACHABLE", "Runtime 暂不可用", "未连通"], [incompatibleProtocol, "Runtime 不兼容"],
  ]) {
    if (code) {
      httpsStatusCodes.set(oldRuntime.device_id, code);
      httpsStatusCodes.set(unpairedRuntime.device_id, code);
    }
    await recheck();
    for (const [runtime, label] of [[oldRuntime, oldLabel], [unpairedRuntime, unpairedLabel]]) {
      const runtimeCard = card(runtime.name);
      await runtimeCard.getByText(label, { exact: true }).waitFor();
      // No SSH management is saved for these Runtimes, so nothing on the card may manage them: not the actions,
      // and not "recheck" either, which reaches the host over the saved SSH account.
      await expectDeviceMenu(runtime.name, [], ["重新检查", ...runtimeActions, enableAutostart, disableAutostart]);
      for (const action of [...runtimeActions, checkAndUpdate]) assert.equal(await button(runtimeCard, action).count(), 0, `${action}: a Runtime without SSH management cannot be managed from its card`);
    }
  }
  assert.deepEqual([startChecks().length, starts().length], beforeHistorical);
  httpsStatusCodes.delete(oldRuntime.device_id);
  httpsStatusCodes.delete(unpairedRuntime.device_id);
  await expectDeviceMenu(manualName, ["测试连接"], [...runtimeActions, enableAutostart, disableAutostart]);

  // A delayed host check cannot restore the password prompt after a catalogue revision changes.
  httpsStatusCodes.set(installedRow.device_id, "HTTPS_DEVICE_UNREACHABLE");
  await recheck();
  await installedUnavailable.waitFor();
  const checkCountBeforeRevision = startChecks().length, startsBeforeRevision = starts();
  const startCheckCaptured = gated("start host check reached the fixture"), startCheckGate = gated("start host check release");
  holdStartCheckReply = () => { startCheckCaptured.release(); return startCheckGate.promise; };
  const staleCheckReply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-start/check-host");
  const revisedRow = { ...installedRow, base_url: "https://server.example.com:9444", updated_at: "2026-04-02T09:01:00.000Z" };
  try {
    await Promise.all([openStart(), Promise.race([
      startCheckCaptured, staleCheckReply.then(() => assert.fail("host check response escaped the fixture gate")),
    ])]);
    await start.waitFor();
    assert.equal(await startPassword.count(), 0);
    rows[rows.indexOf(installedRow)] = revisedRow;
    // Reload the catalogue without changing the account, selected engine, or device status.
    await page.evaluate(async () => (await import("/src/stores/app.ts")).useAppStore().loadManagedDevices());
    await installed.getByText(revisedRow.base_url, { exact: true }).waitFor();
    await start.waitFor({ state: "hidden" });
  } finally {
    holdStartCheckReply = undefined;
    startCheckCaptured.release();
    startCheckGate.release();
  }
  const staleReply = await staleCheckReply;
  assert.equal(staleReply.status(), 200);
  await staleReply.finished();
  assert.equal(await start.isVisible(), false);
  assert.equal(await startPassword.count(), 0);
  assert.deepEqual(starts(), startsBeforeRevision);
  await openStart();
  await startPassword.waitFor();
  assert.equal(await startPassword.inputValue(), "");
  assert.deepEqual(startChecks().slice(checkCountBeforeRevision), [installedRow.updated_at, revisedRow.updated_at].map(expected_updated_at => ({
    id: installedRow.id, connection_id: "fixture-local", expected_connection_revision: "1", expected_updated_at,
  })));
  await dismiss(start);
  assert.deepEqual(starts(), startsBeforeRevision);

  // An incompatible Runtime that is reachable offers the upgrade up front. Reachability is what makes an
  // upgrade meaningful: an unreachable Runtime might not be installed, so it gets check-and-start instead.
  httpsStatusCodes.delete(revisedRow.device_id);
  await recheck();
  await installedAvailable.waitFor();
  httpsStatusCodes.set(revisedRow.device_id, incompatibleProtocol);
  httpsStatusCodes.set(created.device_id, incompatibleProtocol);
  await recheck();
  const incompatibleStatus = card => card.getByText("Runtime 不兼容", { exact: true });
  await incompatibleStatus(installed).waitFor();
  await incompatibleStatus(manual).waitFor();
  assert.equal(await button(installed, updateRuntime).count(), 1, "the upgrade is the incompatible Runtime's primary action");
  for (const action of [startRuntime, stopRuntime]) assert.equal(await button(installed, action).count(), 0, `${action} yields to the upgrade`);
  await installedMenu([], [checkAndUpdate]);
  assert.equal(await button(installed, checkAndUpdate).count(), 0);
  assert.equal(await button(manual, checkAndUpdate).count(), 0);
  assert.equal(await button(manual, updateRuntime).count(), 0, "a Runtime without SSH management cannot be updated from its card");
  await incompatibleStatus(installed).hover();
  await page.getByRole("tooltip").getByText(protocolMessage, { exact: false }).waitFor();
  await openEdit(installName);
  await edit.getByRole("tab", { name: "权限路径", exact: true }).click();
  await error(protocolMessage, edit);
  const folderActions = await edit.getByRole("button", { name: "添加文件夹", exact: true }).all();
  assert.equal(folderActions.length, 2);
  for (const addFolder of folderActions) assert.ok(await addFolder.isDisabled());
  assert.ok(await button(edit, "保存目录权限").isDisabled());
  await dismiss(edit);

  const upgrade = page.getByRole("dialog", { name: "更新设备 Runtime", exact: true });
  const openUpgrade = button(installed, "更新 Runtime");
  const checkUpgrade = button(upgrade, "检查 SSH 主机"), submitUpgrade = button(upgrade, "更新 Runtime");
  const upgradePassword = field("SSH 密码", upgrade);
  const upgradeWarning = /正在运行.*会重启.*更新后仍需手动启动.*开机自启设置会保留/;
  const beforeUpgrade = { checks: startChecks().length, starts: starts().length, installs: installs().length,
    creates: requests("/create").length, updates: requests("/update").length, row: structuredClone(revisedRow) };
  const setLocale = locale => page.evaluate(async locale => {
    (await import("/src/composables/useLocale.ts")).setLocale(locale);
  }, locale);
  const englishUpgrade = page.getByRole("dialog", { name: "Update Device Runtime", exact: true });
  const waitStartCheck = () => page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-start/check-host");
  const expectedUpgradeCheck = { id: revisedRow.id, connection_id: "fixture-local", expected_connection_revision: "1",
    expected_updated_at: revisedRow.updated_at, action: "upgrade" };
  const expectedUpgradeChecks = [], expectedUpgradeStarts = [];
  const assertUpgradePreflight = () => {
    expectedUpgradeChecks.push(expectedUpgradeCheck);
    assert.deepEqual(startChecks().slice(beforeUpgrade.checks), expectedUpgradeChecks);
    assert.deepEqual(starts().slice(beforeUpgrade.starts), expectedUpgradeStarts, "preflight cannot update the Runtime");
  };
  let lastUpgradeConfirmation;
  const upgradePreflight = async (trigger, status = 200) => {
    const [response] = await Promise.all([waitStartCheck(), trigger()]);
    assert.equal(response.status(), status);
    assertUpgradePreflight();
    const reply = await response.json();
    lastUpgradeConfirmation = reply.confirmation_id;
    return reply;
  };
  const zhUpgradeControls = { dialog: upgrade, password: upgradePassword, check: checkUpgrade, submit: submitUpgrade,
    remember: (name = "记住密码 30 分钟") => upgrade.getByRole("checkbox", { name, exact: true }) };
  const enUpgradeControls = {
    dialog: englishUpgrade, password: field("SSH password", englishUpgrade),
    check: button(englishUpgrade, "Check SSH host"), submit: button(englishUpgrade, "Update Runtime"),
    remember: (name = "Remember password for 30 minutes") => englishUpgrade.getByRole("checkbox", { name, exact: true }),
  };
  const expectUpgradePassword = async (result, controls = zhUpgradeControls) => {
    assert.equal(result.trusted, true);
    await controls.password.waitFor();
    assert.equal(await controls.password.inputValue(), "");
    // Keeping the password is on by default; this run types it every time so that each action is checked
    // alone. A retry returns to this form with the previous round's choice, so turn it off from whatever
    // state it is in rather than asserting the default again.
    if (await controls.remember().isChecked()) await uncheckBox(controls.remember());
    assert.equal(await controls.check.count(), 0);
    assert.equal(await controls.dialog.getByText(fingerprint, { exact: true }).count(), 0);
    assert.equal(await controls.submit.count(), 1);
    assert.ok(await controls.submit.isDisabled());
    return result.confirmation_id;
  };

  // Opening performs a credential-free preflight. The late reply cannot reopen the prompt once the
  // builtin connection's directory generation has been replaced; the home preference is not an input.
  const upgradeReached = gated("upgrade preflight reached the fixture");
  const upgradeRelease = gated("upgrade preflight release");
  holdStartCheckReply = () => { upgradeReached.release(); return upgradeRelease.promise; };
  const staleUpgradeCheck = waitStartCheck();
  let upgradeClosedByGeneration = false;
  try {
    await openUpgrade.click();
    // The request must reach the fixture route before anything may invalidate the dialog.
    await Promise.race([upgradeReached.promise, staleUpgradeCheck.then(() => assert.fail("upgrade preflight response escaped the fixture gate"))]);
    await upgrade.getByText(upgradeWarning).waitFor();
    await upgrade.getByRole("status").filter({ hasText: "检测中" }).waitFor();
    assert.equal(await upgradePassword.count(), 0);
    assert.equal(await checkUpgrade.count(), 0);
    assert.equal(await submitUpgrade.count(), 0);
    await setLocale("en");
    await englishUpgrade.getByText(/will restart.*may interrupt terminals and tasks.*will remain stopped until you start it/).waitFor();
    await installed.getByText("Incompatible Runtime", { exact: true }).waitFor();
    await setLocale("zh-CN");
    await selectEngine("cloud-connection");
    assert.equal(await upgrade.isVisible(), true, "the home preference cannot close a builtin-view Runtime dialog");
    await selectEngine(builtinEngineId);
    assert.equal(await upgrade.isVisible(), true, "A → B → A leaves the builtin-view Runtime dialog open");
    // Arm the close event only once the dialog is confirmed visible: a not-yet-mounted dialog is
    // already "hidden", so an early wait would prove nothing.
    const upgradeClosed = upgrade.waitFor({ state: "hidden" });
    // Only a replaced directory generation for the same account closes the builtin-view dialog.
    await loadFixtureAccount(owner);
    await upgradeClosed;
    upgradeClosedByGeneration = true;
  } finally {
    holdStartCheckReply = undefined;
    upgradeReached.release();
    upgradeRelease.release();
  }
  assert.equal(upgradeClosedByGeneration, true, "the dialog closed on the directory generation change");
  const staleUpgradeReply = await staleUpgradeCheck;
  assert.equal(staleUpgradeReply.status(), 200);
  await staleUpgradeReply.finished();
  assertUpgradePreflight();
  assert.equal(await upgradePassword.count(), 0);
  assert.equal(await upgrade.isVisible(), false, "the late preflight reply cannot reopen the prompt");

  await expectUpgradePassword(await upgradePreflight(() => openUpgrade.click()));
  await upgradePassword.fill("cancelled Runtime update password");
  await dismiss(upgrade);
  assert.deepEqual(starts().slice(beforeUpgrade.starts), expectedUpgradeStarts);

  await expectUpgradePassword(await upgradePreflight(() => openUpgrade.click()));
  await upgradePassword.fill("previous account Runtime update password");
  await loadFixtureAccount("second-owner");
  await upgrade.waitFor({ state: "hidden" });
  await loadFixtureAccount(owner);
  assert.deepEqual(starts().slice(beforeUpgrade.starts), expectedUpgradeStarts);

  const enterUpgradePassword = async (controls = zhUpgradeControls) => {
    // A failed action leaves the dialog open with its host confirmation still valid — the retry the message
    // names. So the check button only exists when no confirmation is standing: use it then, and reuse the
    // standing confirmation otherwise instead of asking the host again.
    const confirmation_id = await expectUpgradePassword(await upgradePreflight(() => controls.check.click()), controls);
    const password = "one-time Runtime update password";
    await controls.password.fill(password);
    await controls.password.press("Enter");
    assert.deepEqual(starts().slice(beforeUpgrade.starts), expectedUpgradeStarts, "typing a password cannot confirm the update");
    expectedUpgradeStarts.push({ id: revisedRow.id, connection_id: "fixture-local", confirmation_id, password, remember_password: false, action: "upgrade" });
  };
  const assertUpgradeFailure = async (controls, message, exact = true) => {
    await error(message, controls.dialog);
    if (exact) assert.equal(await controls.dialog.getByRole("alert").textContent(), message);
    // The device's own words may appear as an attached detail line ("the device said: …") — the translated
    // rule is the message — but never as the message itself.
    assert.equal(await controls.dialog.getByText("Opaque Runtime action failure", { exact: true }).count(), 0);
    // A refused action consumes its confirmation, so the dialog is back at the check step — one button, no
    // password box — which is the retry the message names. A preflight refusal never had either.
    assert.equal(await controls.password.count(), 0, "a refused action returns to the check step");
    assert.deepEqual(starts().slice(beforeUpgrade.starts), expectedUpgradeStarts);
  };
  const remoteUpgradeErrors = [
    ["SSH_DEVICE_INSTALL_CONFLICT", "目标机上已有另一套 Runtime 安装或 systemd 服务，与这台设备的记录对不上，无法直接启动或更新。请先在卡片菜单「卸载 Runtime」清掉旧安装，再重新安装；问题仍在时，请核对设备返回的信息。",
      "Another Runtime installation or systemd service on the target does not match this device's record, so it cannot be started or updated directly. Use Uninstall Runtime in the card menu to clear the old installation, then install again. If it persists, check the information the device reported."],
    ["SSH_DEVICE_INSTALL_PATH_UNSAFE", "Anywhere 无法核验目标机上的 Runtime 安装路径。请核对设备的安装位置。",
      "Anywhere couldn't verify the Runtime installation path on the target machine. Check the device's installation location."],
    ["SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH", "目标机实际使用的 HTTPS 地址或 CA 证书与 Anywhere 保存的安装信息不一致。请重新安装 Runtime 以重建记录。",
      "The HTTPS address or CA certificate on the target machine differs from the saved installation settings in Anywhere. Install the Runtime again to rebuild the record."],
    ["SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH", "目标机的安装令牌与 Anywhere 保存的令牌不匹配。请在卡片菜单「卸载 Runtime」后重新安装。",
      "The installation token on the target machine differs from the token saved in Anywhere. Use Uninstall Runtime in the card menu, then install again."],
    ["SSH_DEVICE_RUNTIME_UPGRADE_BUSY", "Linux 上的 Runtime 服务正在启动或续期，请稍后重试。",
      "The Runtime service on Linux is starting or renewing its certificate. Wait a moment and try again."],
    ["SSH_DEVICE_RUNTIME_UPGRADE_IDENTITY_UNVERIFIED", "无法验证当前 Runtime 进程的 HTTPS 身份。请先「停止 Runtime」，再重新启动；仍失败就卸载后重装。",
      "Anywhere couldn't verify the HTTPS identity of the running Runtime process. Stop the Runtime and start it again; if it still fails, uninstall and install it again."],
    ["HTTPS_UPGRADE_DIRECTORY_UNAVAILABLE", "设备上的 Runtime 已更新，但 Anywhere 无法访问配置的数据目录。请核对数据目录和访问权限。",
      "The Runtime was updated on the device, but Anywhere couldn't access the configured data directory. Check the directory and its access permissions."],
  ];
  const localEndpointMessages = {
    en: "The HTTPS address saved in Anywhere differs from the original installation address. Check the address in Anywhere.",
    "zh-CN": "Anywhere 中保存的 HTTPS 地址与原安装地址不一致，请核对 Anywhere 中的设备地址。",
  };
  for (const [locale, controls, openLabel] of [
    ["en", enUpgradeControls, "Update Runtime"], ["zh-CN", zhUpgradeControls, "更新 Runtime"],
  ]) {
    await setLocale(locale);
    nextStartCheckFailure = "HTTPS_START_ENDPOINT_CHANGED";
    await upgradePreflight(() => button(installed, openLabel).click(), 409);
    await assertUpgradeFailure(controls, localEndpointMessages[locale]);
    assert.equal(await controls.submit.count(), 0);
    for (const [code, zh, en] of remoteUpgradeErrors) {
      await enterUpgradePassword(controls);
      nextStartFailure = code;
      await controls.submit.click();
      await assertUpgradeFailure(controls, locale === "en" ? en : zh);
    }
    if (locale === "en") await dismiss(englishUpgrade, "Cancel");
  }
  for (const [code, message] of [
    [incompatibleProtocol, protocolMessage],
    [incompatibleArtifact, artifactMessage],
    ["SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", "新版 Runtime 未通过原设备令牌的认证和能力校验"],
    ["SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", "已回滚到原版本"],
    ["HTTPS_UPGRADE_ENGINE_UNVERIFIED", "设备上的 Runtime 已更新，所选引擎尚未验证"],
  ]) {
    await enterUpgradePassword();
    nextStartFailure = code;
    await submitUpgrade.click();
    await assertUpgradeFailure(zhUpgradeControls, message, false);
  }

  await enterUpgradePassword();
  httpsStatusBarrier = new Promise(resolve => { releaseHttpsStatus = resolve; });
  try {
    const statusAfterUpdate = page.waitForRequest(request => new URL(request.url()).pathname === "/api/devices/status");
    await submitUpgrade.click();
    const statusAfterUpdateBody = (await statusAfterUpdate).postDataJSON();
    assert.ok(Array.isArray(statusAfterUpdateBody.devices), "the page's re-read names a view per device");
    assert.deepEqual(statusAfterUpdateBody.devices.find(view => view.device_id === revisedRow.device_id),
      { device_id: revisedRow.device_id, connection_id: "fixture-local" }, "the HTTPS device is read from the embedded Engine's view");
    await upgrade.waitFor({ state: "hidden" });
    assert.ok(await incompatibleStatus(installed).isVisible(), "the SSH receipt does not replace a fresh device probe");
    httpsStatusCodes.delete(revisedRow.device_id);
    httpsStatusCodes.delete(created.device_id);
  } finally {
    releaseHttpsStatus();
    httpsStatusBarrier = undefined;
  }
  await installedAvailable.waitFor();
  assert.equal(await openUpgrade.count(), 0);
  assert.deepEqual(starts().slice(beforeUpgrade.starts), expectedUpgradeStarts);
  assert.equal(installs().length, beforeUpgrade.installs);
  assert.equal(requests("/create").length, beforeUpgrade.creates);
  assert.equal(requests("/update").length, beforeUpgrade.updates);
  assert.deepEqual(rows.filter(row => row.device_id === revisedRow.device_id), [beforeUpgrade.row],
    "updating retains the original device entry, CA certificate, and data root");

  // A compatible Runtime can still receive a newer package, including storage protection updates. That is the
  // server's declaration, `https_runtime_update`, never something the card infers: with it set, the upgrade is
  // the card's primary action even though the Runtime is reachable and compatible.
  const newerPackageIndex = rows.findIndex(row => row.device_id === revisedRow.device_id);
  const beforeNewerPackage = rows[newerPackageIndex];
  assert.ok(beforeNewerPackage, "the updated Runtime is still in the catalogue");
  rows[newerPackageIndex] = { ...beforeNewerPackage, https_runtime_update: "available" };
  await loadFixtureAccount(owner);
  await installedAvailable.waitFor();
  const onlineUpdateCount = starts().length;
  await button(installed, updateRuntime).waitFor();
  for (const action of [startRuntime, stopRuntime]) assert.equal(await button(installed, action).count(), 0, `${action} yields to the upgrade`);
  await upgradePreflight(() => button(installed, updateRuntime).click());
  await upgradePassword.waitFor();
  assert.ok(await submitUpgrade.isDisabled());
  await dismiss(upgrade);
  assert.equal(starts().length, onlineUpdateCount);
  // "current" and "unknown" are not reasons to show an upgrade: the reachable Runtime is stopped or started again.
  for (const declared of ["current", "unknown"]) {
    rows[newerPackageIndex] = { ...beforeNewerPackage, https_runtime_update: declared };
    await loadFixtureAccount(owner);
    await installedAvailable.waitFor();
    assert.equal(await button(installed, updateRuntime).count(), 0, `https_runtime_update: ${declared} is not an upgrade`);
    assert.equal(await button(installed, stopRuntime).count(), 1, `https_runtime_update: ${declared} leaves the Runtime's own actions in place`);
  }
  rows[newerPackageIndex] = beforeNewerPackage;
  await loadFixtureAccount(owner);
  await installedAvailable.waitFor();

  const runtimeReply = () => page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-start");

  // Runtime operations use independently confirmed SSH transactions.
  const stop = page.getByRole("dialog", { name: "停止设备 Runtime", exact: true });
  const runtimeIdentity = { id: revisedRow.id, device_id: revisedRow.device_id };
  const prepareRuntimeAction = async (dialog, label, action, trigger = () => deviceAction(installName, label)) => {
    const before = starts().length;
    const actionFields = action === undefined ? {} : { action };
    const [response] = await Promise.all([waitStartCheck(), trigger()]);
    assert.equal(response.status(), 200);
    const { confirmation_id, trusted } = await response.json();
    assert.equal(trusted, true);
    assert.deepEqual(startChecks().at(-1), { id: revisedRow.id, connection_id: "fixture-local", expected_connection_revision: "1",
      expected_updated_at: revisedRow.updated_at, ...actionFields });
    const password = field("SSH 密码", dialog);
    const submit = button(dialog, label);
    await password.waitFor();
    assert.equal(await password.inputValue(), "");
    assert.equal(await dialog.getByRole("checkbox", { name: "记住密码 30 分钟", exact: true }).isChecked(), true);
    await uncheckBox(dialog.getByRole("checkbox", { name: "记住密码 30 分钟", exact: true }));
    assert.equal(await dialog.getByText(fingerprint, { exact: true }).count(), 0);
    assert.ok(await submit.isDisabled());
    const secret = `temporary-${action ?? "start"}-fixture-password`;
    await password.fill(secret);
    await password.press("Enter");
    assert.equal(starts().length, before, "only explicit confirmation can submit the password");
    return { submit, secret, pending: { id: revisedRow.id, connection_id: "fixture-local", confirmation_id, ...actionFields, password: secret, remember_password: false } };
  };

  await installedMenu([], [enableAutostart, disableAutostart]);
  const writesBeforeStop = requests("/update").length;
  const stopAction = await prepareRuntimeAction(stop, stopRuntime, "stop", openStop);
  await stop.getByText(/可能中断此设备上的终端和任务.*开机自启设置保持原样/).waitFor();
  httpsStatusBarrier = new Promise(resolve => { releaseHttpsStatus = resolve; });
  try {
    const probe = page.waitForRequest(request => new URL(request.url()).pathname === "/api/devices/status");
    const [stopReply] = await Promise.all([runtimeReply(), stopAction.submit.click()]);
    assert.deepEqual(await stopReply.json(), { ...runtimeIdentity, stopped: true });
    assert.deepEqual(starts().at(-1), stopAction.pending);
    await probe;
    await stop.waitFor({ state: "hidden" });
    await installedAvailable.waitFor();
    await autostartOff.waitFor();
  } finally {
    releaseHttpsStatus();
    httpsStatusBarrier = undefined;
  }
  await installedUnavailable.waitFor();
  await installedMenu();

  assert.equal(requests("/update").length, writesBeforeStop, "stopping the Runtime preserves the catalogue enabled flag");

  // A stopped Runtime is unreachable, but a recorded installation is a fact: the server compared its package
  // with the bundled one and says it is behind. An upgrade writes the new package and restarts the service,
  // so it is exactly what a stopped, behind Runtime needs — offering only "check and start" here left it with
  // no way forward. Reachability still decides when there is no record to go on (the card rule says so).
  const stoppedIndex = rows.findIndex(row => row.device_id === revisedRow.device_id);
  const stoppedRow = rows[stoppedIndex];
  rows[stoppedIndex] = { ...stoppedRow, https_runtime_update: "available" };
  await loadFixtureAccount(owner);
  await installedUnavailable.waitFor();
  await button(installed, updateRuntime).waitFor();
  assert.equal(await button(installed, startRuntime).count(), 0, "an upgrade is the one action for a stopped, behind Runtime");
  rows[stoppedIndex] = stoppedRow;
  // With nothing recorded to compare, reachability is what decides: unreachable means check-and-start.
  httpsStatusCodes.delete(revisedRow.device_id);
  await loadFixtureAccount(owner);
  await installedUnavailable.waitFor();
  await button(installed, startRuntime).waitFor();
  assert.equal(await button(installed, updateRuntime).count(), 0, "with no recorded upgrade, an unreachable Runtime is not offered one");
  // The Runtime stays stopped here on purpose: the start dialog is where a password can be kept, and it only
  // opens for a Runtime that is not running. The section below starts it through that very dialog.

  // A remembered password carries a whole session: once kept, later actions neither ask for it nor send it and
  // the server supplies it. The user stays in charge and can forget it at once, not wait out the thirty minutes.
  await openStart();
  await startPassword.waitFor();
  assert.equal(await startRemember.isChecked(), true);
  await startPassword.fill("kept for the rest of the session");
  const keptReply = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-start");
  await button(start, "启动").click();
  await (await keptReply).finished();
  const keptBody = starts().at(-1);
  assert.deepEqual(keptBody, { id: revisedRow.id, connection_id: "fixture-local",
    confirmation_id: keptBody.confirmation_id, password: "kept for the rest of the session", remember_password: true });
  assert.equal(remembersPassword("server.example.com", 22, "operator"), true);
  await start.waitFor({ state: "hidden" });
  await installedAvailable.waitFor();

  // Opening the same action again asks for nothing, says why, and sends no password.
  await button(installed, stopRuntime).click();
  const stopPasswordHint = stop.getByText("已记住 operator 的密码，本次无需再输入。", { exact: true });
  await stopPasswordHint.waitFor();
  assert.equal(await field("SSH 密码", stop).count(), 0, "a remembered password is not asked for again");
  assert.equal(await stop.getByRole("checkbox", { name: "记住密码 30 分钟", exact: true }).count(), 0);
  assert.ok(await button(stop, stopRuntime).isEnabled(), "nothing is left to type");
  // Forgetting it brings the password back at once.
  const forgetButton = button(stop, "忘记这个密码");
  await forgetButton.waitFor();
  assert.equal(await forgetButton.isDisabled(), false, "forgetting is offered as soon as the remembered password is named");
  const forgotten = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/ssh-password/forget");
  const rechecked = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-start/check-host");
  await forgetButton.click();
  assert.deepEqual(await (await forgotten).json(), { forgotten: true });
  assert.equal(remembersPassword("server.example.com", 22, "operator"), false);
  await rechecked;
  await field("SSH 密码", stop).waitFor();
  await stopPasswordHint.waitFor({ state: "hidden" });
  assert.equal(await stop.getByRole("checkbox", { name: "记住密码 30 分钟", exact: true }).isChecked(), true);
  await dismiss(stop);
  assert.deepEqual(starts().at(-1), keptBody, "forgetting a password changes nothing about the device");
  // Back to an unreachable Runtime, so the primary action is start again for the checks that follow.
  httpsStatusCodes.set(revisedRow.device_id, "HTTPS_DEVICE_UNREACHABLE");
  await recheck();
  await installedUnavailable.waitFor();
  await button(installed, startRuntime).waitFor();

  const startsBeforeUntrustedCheck = starts().length;
  untrustedNextStartCheck = true;
  const [untrustedReply] = await Promise.all([waitStartCheck(), openStart()]);
  assert.equal((await untrustedReply.json()).trusted, false);
  await error("无法检查 SSH 主机，请核对连接设置后重试。", start);
  for (const label of ["SSH 主机", "SSH 端口", "SSH 用户名", "SSH 密码"]) {
    assert.equal(await field(label, start).count(), 0);
  }
  assert.equal(await start.getByText(fingerprint, { exact: true }).count(), 0);
  assert.equal(starts().length, startsBeforeUntrustedCheck);

  const missingStart = await prepareRuntimeAction(start, startDialogSubmit, undefined,
    () => button(start, "检查 SSH 主机").click());
  nextStartFailure = "SSH_DEVICE_NOT_INSTALLED";
  const [missingReply] = await Promise.all([runtimeReply(), missingStart.submit.click()]);
  assert.equal(missingReply.status(), 409);
  await error("这个 SSH 账号下没有已安装的 Runtime，无法启动。如果这台设备还没装过，请用「添加设备 → 通过 SSH 安装」装一个；如果装过但被清掉了，重新安装即可。", start);
  assert.equal(await field("SSH 密码", start).count(), 0);
  assert.equal(await button(start, "重新安装 Runtime").count(), 0);
  await dismiss(start);
  assert.deepEqual(reinstalls(), []);

  // Old account completion cannot consume a new editor or recover the previous password.
  await beginInstall("账号切换中的设备");
  await check();
  await create.getByText(fingerprint, { exact: true }).waitFor();
  await field("SSH 密码").fill("old account password");
  installBarrier = new Promise(resolve => { release = resolve; });
  requested = waitRequest("");
  await confirm();
  await requested;
  await loadFixtureAccount("second-owner");
  await create.waitFor({ state: "hidden" });
  await beginInstall("新账号设备");
  replied = waitReply("");
  release();
  installBarrier = undefined;
  await replied;
  assert.equal(await field("SSH 密码").count(), 0);
  assert.equal(await field("设备名称").inputValue(), "新账号设备");
  await dismiss(create);

  // The fixture catalogue also has an existing installation using system trust.
  const systemCaRow = { ...oldRuntime, tls_ca_pem: undefined, updated_at: "2026-04-01T10:00:00.000Z" };
  rows[rows.indexOf(oldRuntime)] = systemCaRow;
  await loadFixtureAccount(owner);

  // A collapsed SSH draft keeps its custom settings, including when the HTTPS port needs changing.
  const configurationName = "自定义高级设置的 SSH 设备";
  const customRoot = "/srv/anywhere-code-fixture/device-ws";
  const occupiedPort = 10443, replacementPort = 11443;
  const installCountBeforeConfiguration = installs().length;
  const installPassword = field("SSH 密码");
  const fingerprintText = create.getByText(fingerprint, { exact: true });
  const customAddress = port => `https://server.example.com:${port}`;
  const checkCustomInstall = async port => {
    const [reply] = await Promise.all([waitReply("/check-host"), check()]);
    assert.equal(reply.status(), 200);
    const { confirmation_id } = await reply.json();
    await fingerprintText.waitFor();
    await create.getByText("HTTPS 服务地址", { exact: true }).waitFor();
    await create.getByText(customAddress(port), { exact: true }).waitFor();
    await create.getByText(/核对 server\.example\.com:2222 的 SSH 指纹/).waitFor();
    await httpsPort.waitFor({ state: "hidden" });
    assert.equal(await installPassword.inputValue(), "");
    assert.ok(await confirmInstall.isDisabled(), "each host confirmation requires a fresh password");
    return { confirmation_id, request_id: checks().at(-1).request_id };
  };
  const returnToInstallSettings = async port => {
    // The wizard's step follows from whether a host confirmation is standing. A refusal that drops it (a port
    // already in use) has already put the wizard back on its first step with the port field in reach, so there
    // is no "Back" to click. A refusal that keeps it (the host lacks what the Runtime needs) leaves the wizard
    // on verifying the host, where "Back" is the way to the settings, which are as they were typed.
    const onVerify = (await create.locator(".install-step-announce").innerText()).includes("核对并安装");
    if (onVerify) await button(create, "上一步").click();
    await expectSteps(["填写信息", "核对并安装", "完成"], "填写信息");
    await expectInstallAdvancedVisible(true);
    await fingerprintText.waitFor({ state: "hidden" });
    await installPassword.waitFor({ state: "hidden" });
    // Either way, once the settings are in front of the user no message may send them to a button that is gone.
    assert.equal(await button(create, "上一步").count(), 0, "the first step has nothing to go back to");
    for (const alert of await create.getByRole("alert").allInnerTexts()) {
      assert.equal(alert.includes("上一步") || /click "?back"?/i.test(alert), false, `no refusal points at a button that is not there: ${alert}`);
    }
    assert.equal(await createTab("通过 SSH 安装").getAttribute("aria-selected"), "true");
    for (const [input, value] of [[field("设备名称"), configurationName], [field("SSH 主机"), "SERVER.example.com"],
      [field("SSH 用户名"), "operator"], [sshPort, "2222"], [httpsPort, String(port)], [installRoot, customRoot]]) {
      assert.equal(await input.inputValue(), value);
    }
  };
  const installBody = (attempt, password) => ({ ...attempt, connection_id: "fixture-local", password, remember_password: false });
  const failCustomInstall = async (attempt, password, failure, hint) => {
    await installPassword.fill(password);
    nextInstallFailure = failure;
    const [reply] = await Promise.all([waitReply(""), confirm()]);
    assert.equal(reply.status(), failure.status);
    assert.deepEqual(await reply.json(), { code: failure.code, error: failure.error, retryable: false });
    assert.deepEqual(installs().at(-1), installBody(attempt, password));
    await error(hint);
    assert.equal(await page.getByText(failure.error, { exact: false }).count(), 0);
    assert.equal(rows.some(row => row.name === configurationName), false);
  };

  await beginInstall(configurationName);
  await expectInstallAdvancedVisible(false);
  await installAdvanced.click();
  await expectInstallAdvancedVisible(true);
  await sshPort.fill("2222");
  await httpsPort.fill(String(occupiedPort));
  await installRoot.fill(customRoot);
  await installAdvanced.click();
  await expectInstallAdvancedVisible(false);
  const occupiedAttempt = await checkCustomInstall(occupiedPort);
  const customCheck = checks().at(-1);
  assert.deepEqual(customCheck, { connection_id: "fixture-local", request_id: occupiedAttempt.request_id, name: configurationName,
    ssh: { host: "server.example.com", port: 2222, username: "operator" }, https_port: occupiedPort, root_path: customRoot });
  await failCustomInstall(occupiedAttempt, "occupied-port-fixture-password", {
    status: 409, code: "SSH_DEVICE_RUNTIME_PORT_IN_USE", error: "The target HTTPS port is already in use",
  }, new RegExp(`^目标设备的 HTTPS 端口 ${occupiedPort} 已被占用。.*高级设置`));
  await returnToInstallSettings(occupiedPort);

  await httpsPort.fill(String(replacementPort));
  const replacementAttempt = await checkCustomInstall(replacementPort);
  assert.notEqual(replacementAttempt.request_id, occupiedAttempt.request_id, "a different HTTPS port requires a new request identity");
  assert.notEqual(replacementAttempt.confirmation_id, occupiedAttempt.confirmation_id, "the changed port requires fresh host confirmation");
  const replacementCheck = checks().at(-1);
  assert.deepEqual(replacementCheck, { ...customCheck, request_id: replacementAttempt.request_id, https_port: replacementPort });
  assert.equal(installs().length, installCountBeforeConfiguration + 1, "checking the changed settings cannot install with the old password");
  await failCustomInstall(replacementAttempt, "prerequisites-fixture-password", {
    status: 422, code: "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE",
    error: "HTTPS Runtime installation requires a non-root Linux account and the required system tools",
  }, /管理 Runtime 需要非 root 的 Linux 账号和所需的系统工具/);
  await returnToInstallSettings(replacementPort);

  const retryAttempt = await checkCustomInstall(replacementPort);
  assert.deepEqual(checks().at(-1), replacementCheck, "returning without changing settings keeps the same request identity");
  assert.equal(installs().length, installCountBeforeConfiguration + 2);
  await failCustomInstall(retryAttempt, "stale-engine-fixture-password", {
    status: 409, code: "ENGINE_CONTEXT_STALE", error: "Engine connection or credential changed; resolve a new request context",
  }, "所选引擎已变更");
  await installPassword.waitFor({ state: "hidden" });
  await fingerprintText.waitFor({ state: "hidden" });
  const refreshedAttempt = await checkCustomInstall(replacementPort);
  assert.equal(refreshedAttempt.request_id, retryAttempt.request_id);
  const finalPassword = "custom-install-fixture-password";
  await installPassword.fill(finalPassword);
  await dismiss(create, "安装 Runtime");
  assert.deepEqual(installs().at(-1), installBody(refreshedAttempt, finalPassword));
  assert.equal(installs().length, installCountBeforeConfiguration + 4);
  assert.equal(rows.filter(row => row.name === configurationName).length, 1);
  const sourceRow = rows.find(row => row.name === configurationName);
  await card(configurationName).getByText("HTTPS 设备", { exact: true }).waitFor();
  await card(configurationName).getByText(customAddress(replacementPort), { exact: true }).waitFor();

  const assertSecretAbsent = async (secret, message) => {
    const present = await page.evaluate(value => document.body.innerHTML.includes(value)
      || document.body.textContent.includes(value)
      || Array.from(document.querySelectorAll("input, textarea")).some(input => input.value.includes(value)), secret);
    assert.equal(present, false, message);
  };
  const assertTokenAbsent = token => assertSecretAbsent(token,
    "the unrevealed token must not be present even in hidden DOM or input values");

  // A malformed installation reply must neither open a decision dialog nor publish a device.
  const reuseRuntime = button(create, "复用已有 Runtime"), reinstallRuntime = button(create, "卸载并重装");
  const oldReplyRowCount = rows.length;
  await beginInstall("返回旧格式的安装请求");
  await check();
  await fingerprintText.waitFor();
  const oldReplyPassword = "one-time-unexpected-reply-password";
  await installPassword.fill(oldReplyPassword);
  nextInstallPreview = { decision_required: true, decision_id: randomUUID(), root_path: "/srv/runtime", device_id: "existing-001" };
  await confirm();
  await error("安装后返回的 Runtime 信息有误");
  assert.equal(await reuseRuntime.count(), 0);
  assert.equal(await reinstallRuntime.count(), 0);
  assert.equal(await installPassword.count(), 0);
  await assertSecretAbsent(oldReplyPassword, "invalid replies clear the one-time password");
  await dismiss(create);
  assert.equal(rows.length, oldReplyRowCount);
  assert.deepEqual(installDecisions(), []);

  // Path, layout, and compatibility errors each provide guidance without an installation decision.
  const storageUnsafe = "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", installPathUnsafe = "SSH_DEVICE_INSTALL_PATH_UNSAFE";
  const legacyLayoutInUse = "SSH_DEVICE_RUNTIME_LEGACY_LAYOUT_IN_USE";
  for (const [scenario, code, status, message, locale = "zh-CN"] of [
    ["storage-zh", storageUnsafe, 422, /^Anywhere 无法使用此数据根或其中的 Runtime 私有目录。请选择 SSH 账号可读写的目录，Anywhere 会自动创建缺失目录。$/],
    ["install-path-zh", installPathUnsafe, 422, /^Anywhere 无法核验目标机上的 Runtime 安装路径。请核对设备的安装位置。$/],
    ["registry-missing", "SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE", 422, /^无法确认一个当前 SSH 账号可写的 systemd 持久登记目录。请重新检查主机；仍失败就换一个数据目录重装 Runtime。$/],
    ["storage-en", storageUnsafe, 422, /^Anywhere can't use this data root or its private Runtime directory\. Choose a directory the SSH account can read and write to\. Anywhere creates missing directories\.$/, "en"],
    ["install-path-en", installPathUnsafe, 422, /^Anywhere couldn't verify the Runtime installation path on the target machine\. Check the device's installation location\.$/, "en"],
    ["legacy-layout-zh", legacyLayoutInUse, 409, "同一 SSH 账号有旧版 Runtime。请先更新这些设备的 Runtime，或使用另一安装账号。"],
    ["legacy-layout-en", legacyLayoutInUse, 409, /older Runtimes.*Update the Runtime on those devices first.*different SSH account/, "en"],
    ["old-runtime", incompatibleProtocol, 409, protocolMessage],
    ["bundled-runtime", incompatibleArtifact, 409, artifactMessage],
  ]) {
    const checkCount = checks().length, installCount = installs().length, rowCount = rows.length;
    await beginInstall(`安装失败提示 ${scenario}`);
    await field("SSH 主机").fill(`${scenario}.install.example.com`);
    const [hostCheck] = await Promise.all([waitReply("/check-host"), check()]);
    assert.equal(hostCheck.status(), 200);
    const { confirmation_id } = await hostCheck.json();
    const attempt = { confirmation_id, request_id: checks().at(-1).request_id };
    await fingerprintText.waitFor();
    const password = `one-time-${scenario}-fixture-password`;
    await installPassword.fill(password);
    if (locale === "en") await setLocale(locale);
    const opaqueError = `Opaque fixture installation failure ${scenario}`;
    nextInstallFailure = { code, status, error: opaqueError };
    const [reply] = await Promise.all([waitReply(""), locale === "en" ? button(page, "Install Runtime").click() : confirm()]);
    assert.equal(reply.status(), status);
    assert.deepEqual(await reply.json(), { code, error: opaqueError, retryable: false });
    await page.getByRole("alert").filter({ hasText: message }).waitFor();
    assert.equal(await page.getByText(opaqueError, { exact: false }).count(), 0);
    if (locale === "en") await setLocale("zh-CN");
    if (status === 422) {
      await button(create, "检查 SSH 主机").waitFor();
      assert.equal(await installPassword.count(), 0);
      assert.equal(await button(create, "调整权限并继续").count(), 0);
      assert.equal(await reuseRuntime.count(), 0);
      assert.equal(await reinstallRuntime.count(), 0);
      await assertSecretAbsent(password, "unsafe paths require a fresh SSH confirmation");
      if (code === storageUnsafe) {
        await expectInstallAdvancedVisible(true);
        assert.equal(await installRoot.inputValue(), "~/.anywhere-code/device-ws");
      }
    } else if (code === legacyLayoutInUse) {
      await fingerprintText.waitFor();
    }
    await dismiss(create);
    assert.equal(checks().length, checkCount + 1);
    assert.deepEqual(installs().slice(installCount), [installBody(attempt, password)]);
    assert.equal(rows.length, rowCount);
    assert.deepEqual(installDecisions(), []);
  }

  // Signing in as root is met with an account to create, not with a failure. The Runtime is a long-running
  // remote executor and does not run as root, but a root login is exactly what can create the account that
  // will. The wizard grows a step for it, and the installation carries on as that account.
  await loadFixtureAccount(owner);
  const rootName = "以 root 安装的设备", rootAccount = "anywhere-build";
  const rootCreationCount = rows.length, rootInstallCount = installs().length;
  await openCreate();
  await option("通过 SSH 安装");
  await field("设备名称").fill(rootName);
  await field("SSH 主机").fill("root-host.example.com");
  await field("SSH 用户名").fill("root");
  await check();
  await create.getByText(fingerprint, { exact: true }).waitFor();
  // An ordinary installation has three steps. Root has one more, inserted once the host refuses it.
  await expectSteps(["填写信息", "核对并安装", "完成"], "核对并安装", ["填写信息"]);
  // Root is not refused, but it is not silent either: the risk rides the host check, so it is in front of the
  // user before any password is typed. Only the button that accepts it lets the installation go on.
  const rootWarning = "将以 root 账号安装 Runtime。root 拥有这台机器的全部权限，任何运行中的问题都可能影响整个系统。确认你了解这个风险并继续？";
  await create.getByText(rootWarning, { exact: true }).waitFor();
  assert.equal(installs().length, rootInstallCount, "nothing is installed while the root risk is unaccepted");
  await button(create, "我了解风险，继续安装").click();
  await create.getByText(rootWarning, { exact: true }).waitFor({ state: "hidden" });
  await field("SSH 密码").fill("root-one-time-password");
  // The ordinary install button now carries the acknowledgement to the host. Root is never kept, and the form
  // offers no way to ask, so the request says nothing about keeping the password.
  await confirm();
  const rootAttempt = installs().at(-1);
  assert.equal(rootAttempt.accept_root_risk, true, "the accepted risk is what the attempt carries");
  assert.equal(Object.hasOwn(rootAttempt, "remember_password"), false, "no request asks to keep a root password");
  // The refusal is explained, in terms of what to do about it, and it is what adds the step.
  await create.getByText(/root-host\.example\.com:22 上登录的是 root 账号。Runtime 是常驻的远程执行服务，不以 root 运行。/).waitFor();
  await expectSteps(["填写信息", "创建专用账号", "核对并安装", "完成"], "创建专用账号", ["填写信息"]);
  assert.equal(await field("新账号的用户名").count(), 1);
  assert.equal(await field("新账号的密码").count(), 1);
  // The root password is asked for again — it is what creates the account — and is not kept.
  await field("SSH 密码").fill("root-one-time-password");
  assert.equal(await create.getByText(/只用来创建上面的新账号，用完即弃，不会保存。/).count(), 1);
  await field("新账号的用户名").fill(rootAccount);
  await field("新账号的密码").fill("account-password");
  // Whether to keep a password is one setting across the wizard, not a per-step default: the first installation
  // turned it off on purpose, and it is still off here. Put it back on, so that turning it off below is a choice
  // this step makes, not the earlier one still standing.
  const rememberNewPassword = create.getByRole("checkbox", { name: "记住新账号的密码 30 分钟", exact: true });
  assert.equal(await rememberNewPassword.isChecked(), false, "the remember setting carries over from the last installation");
  await rememberNewPassword.locator("xpath=ancestor::label[1]").click();
  assert.equal(await rememberNewPassword.isChecked(), true);
  await uncheckBox(rememberNewPassword);
  const accountCreated = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-install/create-account");
  // The account having been created is said in a toast on the page, not inside the dialog, and a toast does not
  // stay: wait for it before it is triggered.
  const accountToast = page.locator(".el-message").filter({ hasText: `已创建账号 ${rootAccount}，正在用它继续安装。` });
  await button(create, "创建账号并继续").click();
  assert.deepEqual(await (await accountCreated).json(), { username: rootAccount });
  // The wizard carries on as the new account: the account step is behind, the host is verified for it, and
  // root is no longer the account being installed with.
  await accountToast.waitFor();
  await expectSteps(["填写信息", "创建专用账号", "核对并安装", "完成"], "核对并安装", ["填写信息", "创建专用账号"]);
  await create.getByText(rootAccount, { exact: true }).waitFor();
  assert.equal(remembersPassword("root-host.example.com", 22, "root"), false, "a root password is never kept");
  assert.equal(checks().at(-1).ssh.username, rootAccount, "the host is checked again for the account that installs");
  // Installing from here signs in as the new account and writes one row.
  await field("SSH 密码").fill("account-password");
  // A saved installation needs no further click: the dialog closes by itself, the list is read again, and a
  // toast on the page says what was saved. "Refresh the device list" is only what the button is called when
  // that reading failed and the dialog is opened again.
  const installedToast = page.locator(".el-message").filter({ hasText: "已保存 SSH 管理记录。可在设备卡片启动 Runtime。" });
  await confirm();
  await create.waitFor({ state: "hidden" });
  await installedToast.waitFor();
  assert.equal(rows.length, rootCreationCount + 1);
  // Two install requests were made for one row, and both were needed: the one as root is how the host said
  // root cannot carry the Runtime, and the one as the created account is what installed. The request as the
  // account carries nothing left over from root: no risk acknowledgement, and no request to keep the password.
  assert.equal(installs().length, rootInstallCount + 2, "one refused request as root, one installation as the account");
  assert.equal(installs().at(-1).accept_root_risk, undefined, "the account's installation declares no root risk");
  assert.equal(installs().at(-1).remember_password, false, "the account's password is not kept unless asked");
  assert.equal(rows.at(-1).name, rootName);
  assert.equal(rows.at(-1).ssh_management.username, rootAccount, "the Runtime is managed as the created account");
  assert.equal(rows.at(-1).ssh_management.username === "root", false);
  await card(rootName).getByText("HTTPS 设备", { exact: true }).waitFor();

  // The account stays behind if the installation then fails: the user is told, so they can remove it.
  const abandonedName = "建好账号但安装失败的设备", abandonedAccount = "anywhere-abandoned";
  await openCreate();
  await option("通过 SSH 安装");
  await field("设备名称").fill(abandonedName);
  await field("SSH 主机").fill("root-host.example.com");
  await field("SSH 用户名").fill("root");
  await check();
  await create.getByText(fingerprint, { exact: true }).waitFor();
  // As before, the risk of signing in as root rides the host check and has to be accepted before the attempt.
  await create.getByText("将以 root 账号安装 Runtime。root 拥有这台机器的全部权限，任何运行中的问题都可能影响整个系统。确认你了解这个风险并继续？", { exact: true }).waitFor();
  await button(create, "我了解风险，继续安装").click();
  await field("SSH 密码").fill("root-one-time-password");
  await confirm();
  await create.getByText(/上登录的是 root 账号/).waitFor();
  await field("SSH 密码").fill("root-one-time-password");
  await field("新账号的用户名").fill(abandonedAccount);
  await field("新账号的密码").fill("account-password");
  const abandonedCreated = page.waitForResponse(response => new URL(response.url()).pathname === "/api/devices/https-install/create-account");
  // The toast is on the page and does not stay, so it is waited for before it is triggered.
  const abandonedToast = page.locator(".el-message").filter({ hasText: `已创建账号 ${abandonedAccount}，正在用它继续安装。` });
  await button(create, "创建账号并继续").click();
  await (await abandonedCreated).finished();
  await abandonedToast.waitFor();
  await field("SSH 密码").waitFor();
  await field("SSH 密码").fill("account-password");
  nextInstallFailure = { status: 422, code: "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE", error: "Opaque prerequisites failure" };
  await confirm();
  // The failure says the account was kept, naming it, so nobody has to guess what was left behind.
  await create.getByText(new RegExp(`已在目标机上创建账号 ${abandonedAccount}。安装没有完成，这个账号被保留了下来`)).waitFor();
  assert.equal(rows.some(row => row.name === abandonedName), false, "a failed installation publishes no device");
  await dismiss(create);

  await checkDeviceShareSettings({ page, origin, rows, fixtureCatalogues, owner, share, loadFixtureAccount,
    sourceRow, wsRow: rows.find(row => row.name === wsName), manualRow: rows.find(row => row.name === manualName), legacy,
    assertTokenAbsent, selectEngine, navigate, failList: () => { failNextList = true; }, countDeviceCreates: () => requests("/create").length });

  assert.deepEqual(installDecisions(), []);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  await page.evaluate(async () => {
    window.__deviceRootApp.unmount();
    (await import("/src/utils/userScope.ts")).clearUserScope();
  });
  console.log("PASS manual HTTPS and WebSocket, SSH Runtime install/start/update, device share copy/paste, authorization and cancellation");
} finally {
  try { await closeFixturePage(page); }
  finally { await browser.close(); }
}
