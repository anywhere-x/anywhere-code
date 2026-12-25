// Real ChatView, MarkdownRenderer and WorkspacePanel. Only the backend is fixture-owned.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { startBrowserSourceServer } from "./browserSourceServer.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";
import { installObservationFixture, observationItem, observationOpening } from "./fixtures/sessionObservation.mjs";
import { createDeviceStatusFixture } from "./fixtures/deviceStatus.mjs";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { idleSessionStatus, fulfillSessionCatalog, isSessionCatalogRequest } from "./fixtures/sessionCatalog.mjs";

assert.ok(process.env.CHAT_TEST_URL, "CHAT_TEST_URL must explicitly select an isolated source-test port");
const testUrl = new URL(process.env.CHAT_TEST_URL);
assert.ok(testUrl.protocol === "http:" && ["127.0.0.1", "localhost"].includes(testUrl.hostname) && testUrl.port,
  "CHAT_TEST_URL must name an explicit loopback HTTP test port");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");

const root = "/fixture/project";
const chatParent = "zz-chat-branch";
const chatFolder = "chat-target";
const previewParent = "zz-preview-branch";
const previewFolder = "preview-target";
const externalFolder = "external-target";
const externalPath = `${root}-outside/${externalFolder}`;
const owner = "directory-links-owner";
const connection = createEngineConnectionFixture(owner);
const workspace = { id: "project-space", project_id: "fixture-project", device_id: "local", path: root, name: "Reveal root" };
const model = { id: "fixture-model", model: "Fixture model", provider_id: "fixture-provider", provider_type: "openai",
  provider_enabled: 1, enabled: 1, api_format: "chat", input_types: ["text"], thinking_options: [{ value: "off", label: "Off" }],
  capabilities: { tool_calling: true, reasoning: false, structured_output: false } };
const timestamp = "2026-11-15T00:00:00.000Z";
const session = {
  id: "directory-links", binding_state: "bound", connection_id: connection.connection_id, product_id: connection.product_id,
  engine_session_id: "fixture-engine-session", agent_id: "main", title: "Directory links", model_id: model.id,
  project_id: workspace.project_id, project_path: root, group_name: null, pinned: 0, archived: 0,
  workspaces: [workspace], active_workspace_id: workspace.id, created_at: timestamp, updated_at: timestamp,
};
const agent = {
  rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null, suspended: false, step: 0, stage: null,
  tool_sources: [], config_request_id: null, model: { id: model.id, name: model.model, provider: "openai-chat", thinking_level: "off" },
  permission: { preset: "workspace_default", presence: "attended", attitude: "cautious" }, context_usage: null, last_call: null, todos: [],
  workspace: { id: workspace.id, cwd: root, list: [{ id: workspace.id, cwd: root, device: workspace.device_id, name: workspace.name }] },
};
const entry = (key, kind, payload, seq) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq,
  run_id: "fixture-run", step: null, rev: 1, replaces: [] });
const run = entry("fixture-run", "run", { outcome: "completed", started_at: 1, ended_at: 5, fork_to_seq: 5 }, 1);
const items = [
  entry("input", "input.received", { request_id: "fixture-input", messages: [{ role: "user", content: "Find these directories" }] }, 2),
  entry("answer", "model.call.content", { content:
    `[Reveal conversation directory](${root}/${chatParent}/${chatFolder}/) · [Browse external directory](${externalPath}/)` }, 3),
];

const draftName = "draft.txt";
const guideName = "guide.md";
const draftContent = "Original draft";
const unsavedContent = "Unsaved draft survives directory navigation";
const relativeLabel = "Reveal relative preview directory";
const files = new Map([
  [`${root}/${draftName}`, draftContent],
  [`${root}/${guideName}`, `# Directory guide\n\n[${relativeLabel}](./${previewParent}/${previewFolder}/)`],
  [`${root}/00-sibling/already-expanded.txt`, "Existing expanded sibling"],
  [`${root}/${chatParent}/chat-peer.txt`, "Conversation peer"],
  [`${root}/${chatParent}/${chatFolder}/chat-child.txt`, "Conversation child"],
  [`${root}/${previewParent}/preview-peer.txt`, "Preview peer"],
  [`${root}/${previewParent}/${previewFolder}/preview-child.txt`, "Preview child"],
  [`${externalPath}/external-only.txt`, "Outside the project"],
]);
const directories = new Map();
const addEntry = (path, entry) => directories.set(path, [...(directories.get(path) ?? []), entry]);
for (const [path, content] of files) {
  const parts = path.split("/");
  const name = parts.pop();
  addEntry(parts.join("/"), { name, type: "file", size: Buffer.byteLength(content), modified_at: 0 });
}
for (const path of [...directories.keys()].filter(path => path.startsWith(`${root}/`))) {
  const parts = path.split("/");
  const name = parts.pop();
  addEntry(parts.join("/"), { name, type: "directory", size: null, modified_at: 0 });
}
// Place both ancestors below the fold while the tree is scrolled to the top.
for (let index = 1; index <= 60; index++) {
  const name = `padding-${String(index).padStart(2, "0")}`;
  addEntry(root, { name, type: "directory", size: null, modified_at: 0 });
  directories.set(`${root}/${name}`, []);
}

const apiErrors = [];
const pageErrors = [];
/** Every content request with the user action it happened under: "open" (an explicit file open) or "reveal". */
const fileReads = [];
/** Which action is running. A headless Chromium emits a window blur+focus pair around in-page clicks, and a window
 * regaining focus legitimately re-reads the clean active document (pinned by dynamicPanelComponents.test.ts). That
 * refresh is not part of a directory reveal, so reads are attributed to the action and the reveal contract is
 * asserted on the reveal window alone. */
let readPhase = "open";
const directoryReads = new Set();
const source = await startBrowserSourceServer({ port: Number(testUrl.port) });
let browser, page, stage = "startup";
try {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ locale: "en-US", viewport: { width: 1540, height: 720 }, serviceWorkers: "block" });
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => pageErrors.push(error.message));
  await installObservationFixture(page);
  await page.route(url => ["http:", "https:"].includes(url.protocol) && url.origin !== source.origin, route => {
    apiErrors.push(`External fixture request ${route.request().url()}`);
    return route.abort();
  });
  await page.route(url => url.origin === source.origin && url.pathname.startsWith("/api/"), route => {
    const request = route.request();
    const url = new URL(request.url());
    const apiPath = url.pathname;
    const method = request.method();
    const body = request.postDataJSON() ?? {};
    const json = value => route.fulfill({ json: value });
    const unexpected = () => {
      apiErrors.push({ path: `${apiPath}${url.search}`, method, body });
      return route.fulfill({ status: 501, json: { code: "UNEXPECTED_FIXTURE_API", error: apiPath } });
    };
    const normalize = path => typeof path === "string" ? path.replace(/\/+$/, "") : "";
    const stat = location => {
      if (location?.deviceId !== workspace.device_id) return;
      const path = normalize(location.path);
      if (directories.has(path)) return { path: location.path, type: "directory", size: 0, modified_at: 0, content_hash: "" };
      if (files.has(path)) {
        const content = files.get(path);
        return { path: location.path, type: "file", size: Buffer.byteLength(content), modified_at: 0,
          content_hash: createHash("sha256").update(content).digest("hex") };
      }
    };
    if (isSessionCatalogRequest(apiPath)) return fulfillSessionCatalog(route, [session]);
    switch (apiPath) {
      case "/api/auth/me": return json({ authEnabled: false, user: { userId: owner, username: "fixture", displayName: "Fixture" } });
      case "/api/engine-connections": return json({ connections: [connection] });
      case "/api/sessions/timeline/read": {
        if (method !== "POST" || body.session_id !== session.id || body.agent_id !== session.agent_id) return unexpected();
        const entries = items.map(item => observationItem(item, session.agent_id));
        const runItem = observationItem(run, session.agent_id);
        if (body.run_id !== undefined) {
          return body.run_id === runItem.run_id ? json({ run: runItem, items: entries }) : unexpected();
        }
        return json({
          ...observationOpening(session.id, session.agent_id, { agent, items: [runItem, ...entries] }),
          complete_run_ids: [runItem.run_id],
        });
      }
      case "/api/sessions/status": return json({ items: [idleSessionStatus(session)], server_time: timestamp });
      case "/api/sessions/mark-read": return json({ last_read_completed_run_id: null, last_read_completed_rev: 0 });
      case "/api/sessions/accepted-rules": return json({ rules: [] });
      case "/api/sessions/processes": return json({ session_id: body.session_id, processes: [], records: [] });
      case "/api/devices": return json({ items: [{ device_id: workspace.device_id, name: "Fixture device", type: "local", enabled: true, config: {} }], default_device_id: workspace.device_id });
      case "/api/devices/status": return json(createDeviceStatusFixture([{ device_id: workspace.device_id, type: "local" }]));
      case "/api/projects":
        if (method !== "GET" || url.searchParams.has("connection_id")) return unexpected();
        return json({ items: [{ id: workspace.project_id, title: "Fixture project", owner_user_id: owner,
          created_at: timestamp, updated_at: timestamp, sort_order: 0, workspaces: [workspace] }] });
      case "/api/git/status":
        if (method !== "GET" || url.searchParams.get("device_id") !== workspace.device_id || url.searchParams.get("path") !== root) return unexpected();
        return json({ device_id: workspace.device_id, path: root, state: "not_repo", repo_root: "", branch: "", commit: "",
          detached: false, upstream: "", ahead: 0, behind: 0, changed: null });
      case "/api/models":
      case "/api/models/available": return json({ items: [model] });
      case "/api/models/model-policy": return json([]);
      case "/api/permission/presets": return method === "POST" ? json({ presets: [] }) : unexpected();
      case "/api/settings": return json({});
      case "/api/providers":
      case "/api/skills":
      case "/api/tools": return json({ items: [] });
      case "/api/files/list": {
        const path = normalize(body.path);
        const entries = directories.get(path);
        if (method !== "POST" || body.deviceId !== workspace.device_id || !entries) return unexpected();
        directoryReads.add(path);
        return json({ deviceId: body.deviceId, path: body.path, entries });
      }
      case "/api/files/batch-list":
        if (method !== "POST" || body.deviceId !== workspace.device_id || !Array.isArray(body.paths) || !body.paths.length ||
            !body.paths.every(path => directories.has(normalize(path)))) return unexpected();
        return json({ results: body.paths.map(path => ({ path, entries: directories.get(normalize(path)) })) });
      case "/api/files/stat": {
        const info = stat(body.location);
        return method === "POST" && info ? json(info) : unexpected();
      }
      case "/api/files/batch-stat":
        if (method !== "POST" || !Array.isArray(body.locations) || !body.locations.length || !body.locations.every(stat)) return unexpected();
        return json({ results: body.locations.map(location => ({ location, stat: stat(location) })) });
      case "/api/files/get":
      case "/api/files/read": {
        const get = apiPath.endsWith("/get");
        const location = get ? Object.fromEntries(url.searchParams) : body.location;
        if (method !== (get ? "GET" : "POST") || stat(location)?.type !== "file") return unexpected();
        const path = normalize(location.path);
        fileReads.push({ phase: readPhase, kind: get ? "peek" : "body", path });
        return route.fulfill({ contentType: "text/plain", body: files.get(path) });
      }
      default: return unexpected();
    }
  });

  await page.goto(`${source.origin}/#/chat/${session.id}`);
  const conversationLink = page.getByRole("link", { name: "Reveal conversation directory", exact: true });
  await conversationLink.waitFor();
  await page.getByRole("button", { name: "Expand the sidebar", exact: true }).click();
  await page.getByRole("button", { name: "Files", exact: true }).click();

  const tree = page.getByRole("region", { name: "File tree", exact: true });
  const content = page.getByRole("region", { name: "File content", exact: true });
  const rootPicker = tree.getByRole("button", { name: /^Browse workspace:/ });
  // Tree rows have no role. Compare their rendered selection color and actual geometry.
  const row = name => tree.locator(".wp-node").filter({ has: page.getByText(name, { exact: true }) });
  const list = tree.locator(".wp-tree-list");
  const editor = content.locator('.cm-content[contenteditable="true"]');
  const tab = name => content.getByTitle(`Fixture device：${root}/${name}`, { exact: true });
  const unsaved = tab(draftName).getByTitle("Unsaved changes", { exact: true });
  const previewLink = content.getByText(relativeLabel, { exact: true });
  const expectedRootTitle = "Browse workspace: Reveal root · project";

  async function assertRoot(title, message) {
    await tree.getByRole("button", { name: title, exact: true }).waitFor();
    assert.equal(await rootPicker.getAttribute("aria-label"), title, message);
  }
  async function assertTabs() {
    assert.ok(await tab(draftName).isVisible(), "the existing draft tab remains open");
    assert.ok(await unsaved.isVisible(), "the existing draft remains dirty");
    assert.ok(await tab(guideName).isVisible(), "the existing Markdown tab remains open");
  }
  const getSelectionColor = node => node.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
    return getComputedStyle(element).backgroundColor;
  });
  const getGeometry = node => node.evaluate(element => {
    const scroller = element.closest(".wp-tree-list");
    const { top, bottom } = element.getBoundingClientRect();
    const viewportTop = scroller.getBoundingClientRect().top + scroller.clientTop;
    return { top, bottom, viewportTop, viewportBottom: viewportTop + scroller.clientHeight, scrollTop: scroller.scrollTop };
  });

  stage = "open and edit the project files";
  await row("00-sibling").click();
  await row("already-expanded.txt").waitFor();
  await assertRoot(expectedRootTitle, "the viewer starts at the session's project root");
  await row(draftName).click();
  await editor.getByText(draftContent, { exact: true }).waitFor();
  await editor.fill(unsavedContent);
  await unsaved.waitFor();
  await row(guideName).click();
  await previewLink.waitFor();
  await assertTabs();
  await page.mouse.move(0, 0);
  const selectedColor = await getSelectionColor(row(guideName));
  assert.notEqual(selectedColor, await getSelectionColor(row("00-sibling")), "the active guide has a visible selection highlight");

  async function reveal(link, parent, target, child, sibling, activate = () => link.click()) {
    readPhase = "reveal";
    try {
    await list.evaluate(element => element.scrollTo({ top: 0, behavior: "instant" }));
    const before = await getGeometry(row(parent));
    assert.ok(before.top >= before.viewportBottom && before.scrollTop === 0, `${parent} must start below the tree viewport`);
    assert.equal(await row(target).count(), 0, `${parent} must start collapsed`);
    await activate();
    await row(child).waitFor();
    await assertRoot(expectedRootTitle, `${target} must keep the project root title`);
    assert.ok(await row("already-expanded.txt").isVisible(), "the existing expanded sibling stays in the tree");
    assert.ok(await row(sibling).isVisible(), "expanding the ancestor retains the target's siblings");
    const targetRow = row(target);
    assert.equal(await getSelectionColor(targetRow), selectedColor, `${target} has the tree selection highlight`);
    const after = await getGeometry(targetRow);
    assert.ok(after.scrollTop > before.scrollTop && after.top >= Math.max(after.viewportTop, 0) - 1
      && after.bottom <= Math.min(after.viewportBottom, page.viewportSize().height) + 1,
    `${target} must be scrolled fully into the tree viewport: ${JSON.stringify(after)}`);
    await assertTabs();
    assert.ok(await previewLink.isVisible(), "directory reveal leaves the Markdown preview active");
    assert.equal(await tree.evaluate(region => region.contains(document.activeElement)), false, "scrolling the tree does not steal document focus");
    } finally { readPhase = "open"; }
  }

  stage = "conversation Markdown directory link";
  await reveal(conversationLink, chatParent, chatFolder, "chat-child.txt", "chat-peer.txt", async () => {
    await conversationLink.focus();
    await conversationLink.press("Enter");
  });
  stage = "relative Markdown preview directory link";
  await reveal(previewLink, previewParent, previewFolder, "preview-child.txt", "preview-peer.txt");
  assert.ok(await row("chat-child.txt").isVisible(), "the first reveal's expanded subtree survives the second reveal");
  await tab(draftName).click();
  await editor.getByText(unsavedContent, { exact: true }).waitFor();

  stage = "outside-project directory link";
  // This root shares a string prefix with the project but is a separate directory.
  readPhase = "reveal";
  try {
  await page.getByText("Browse external directory", { exact: true }).click();
  await row("external-only.txt").waitFor();
  await assertRoot(`Browse workspace: ${externalFolder}`, "an external directory becomes the browsing root");
  assert.equal(await row("00-sibling").count(), 0, "the previous tree is replaced for an external directory");
  } finally { readPhase = "open"; }
  await assertTabs();
  await editor.getByText(unsavedContent, { exact: true }).waitFor();
  // Opening a text file issues exactly two content requests: an 800-byte binary peek on /files/get, then the body on
  // /files/read. Both are recorded, split by the user action they happened under.
  const opened = fileReads.filter(read => read.phase === "open" && read.kind === "peek").map(read => read.path);
  assert.deepEqual(opened, [`${root}/${draftName}`, `${root}/${guideName}`], "each file is opened (peeked) exactly once");
  // The reveal contract: a directory reveal reads no file content at all — neither a peek nor a body.
  assert.deepEqual(fileReads.filter(read => read.phase === "reveal"), [], "a directory reveal reads no file content");
  // Outside reveals, a body re-read can only be the window-regain-focus refresh of the clean active document
  // (headless Chromium emits a window blur+focus pair around in-page clicks; the refresh itself is pinned by
  // dynamicPanelComponents.test.ts). Count per file: the first body read is the open, anything beyond is a refresh.
  const bodies = fileReads.filter(read => read.phase === "open" && read.kind === "body");
  const bodyCount = new Map();
  for (const read of bodies) bodyCount.set(read.path, (bodyCount.get(read.path) ?? 0) + 1);
  assert.deepEqual([...bodyCount.keys()], [`${root}/${draftName}`, `${root}/${guideName}`], "only the opened files are ever read");
  assert.ok([...bodyCount.keys()].every(path => opened.includes(path)), "a body read may only target an opened file");
  const refreshes = [...bodyCount.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
  assert.ok(refreshes <= 3, `focus refreshes are bounded by the number of reveals (got ${refreshes})`);
  for (const path of [`${root}/${chatParent}`, `${root}/${chatParent}/${chatFolder}`, `${root}/${previewParent}`, `${root}/${previewParent}/${previewFolder}`, externalPath]) {
    assert.ok(directoryReads.has(path), `must list the exact directory ${path} on the session's device`);
  }
} catch (error) {
  console.error("workspaceDirectoryLinks failed", { stage, apiErrors, pageErrors });
  throw error;
} finally {
  try {
    if (page) await closeFixturePage(page);
  } finally {
    try { await browser?.close(); }
    finally { await source.close(); }
  }
}
assert.deepEqual(apiErrors, [], "all business requests stay within the fixture contract");
assert.deepEqual(pageErrors, [], "no uncaught browser errors");
console.log("workspaceDirectoryLinks: PASS (conversation and preview links, root and siblings, dirty tabs, expanded selection, focus, scroll geometry, external directory)");
