// Renderer integration only: desktop-authenticated product-session events are contract fixtures.
// Does NOT exercise HTTP MCP credentials, engine→product authentication, or native Electron guests.
// Run against an isolated Vite server (VITE_BACKEND_URL=http://127.0.0.1:1).
import { idleSessionStatus, fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { observationOpening } from './fixtures/sessionObservation.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:19337';
const executablePath = process.env.EXECUTABLE_PATH || process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const { initial } = JSON.parse(await readFile(new URL('./fixtures/timeline-sse-mix.json', import.meta.url), 'utf8'));
const P = 'ps_x', E = 's_x', Q = 'ps_q';
const owner = 'browser-mcp-session-fixture';
const timestamp = '2026-11-12T00:00:00Z';
const connection = { connection_id: 'builtin', owner_user_id: owner, name: 'Fixture engine', kind: 'builtin_local', endpoint: 'http://127.0.0.1:1', deployment_id: 'fixture-deployment', product_id: 'fixture-product', connection_revision: '1', product_auth_version: '1', product_key_version: '1', state: 'active', credential_configured: true, configuration_sharing_allowed: true, created_at: timestamp, updated_at: timestamp };
const session = id => ({ id, binding_state: 'bound', connection_id: connection.connection_id, deployment_id: connection.deployment_id, product_id: connection.product_id, engine_session_id: id === P ? E : 's_q', agent_id: 'main', title: `Browser fixture ${id}`, group_name: null, project_id: null, project_path: null, pinned: 0, archived: 0, created_at: timestamp, updated_at: timestamp, workspaces: [], active_workspace_id: '' });
const sessions = [session(P), session(Q)];
const openings = Object.fromEntries(sessions.map(({ id, agent_id }) => [
  id, observationOpening(id, agent_id, { agent: initial.agent }),
]));
const calls = [], unexpected = [], errors = [], external = [];
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN' });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  // Fail closed: fixture API contracts are the only data source; no real user services/pages.
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(request.url()); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const path = url.pathname, body = request.postData() ? request.postDataJSON() : {};
    calls.push({ path, body });
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/api/auth/me') return json({ authEnabled: false, user: { userId: owner, username: owner, displayName: 'Fixture' } });
    if (path === '/api/engine-connections') return json({ connections: [connection] });
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, sessions);
    if (path === '/api/sessions/status') return json({ items: sessions.map(idleSessionStatus), server_time: new Date().toISOString() });
    if (request.method() === 'POST' && path === '/api/sessions/timeline/read') {
      const opening = openings[body.session_id];
      if (opening && opening.snapshot.agent_id === body.agent_id && body.run_id === undefined && body.before === undefined) return json(opening);
    }
    if (path === '/api/sessions/processes') return json({ processes: [], records: [] });
    if (path === '/api/sessions/accepted-rules') return json({ session_id: url.searchParams.get('session_id'), rules: [] });
    if (path === '/api/sessions/mark-read') return json({ last_read_completed_run_id: body.completed_run_id, last_read_completed_rev: body.rev });
    if (path === '/api/permission/presets') return json({ presets: [] });
    if (path === '/api/models/model-policy') return json([]);
    if (path === '/api/devices') return json({ items: [], default_device_id: null });
    if (path === '/api/devices/status') return json({ devices: [], engine_reachable: false });
    if (path === '/api/settings') return json({});
    if (path === '/api/terminals/list') return json({ terminals: [] });
    if (['/api/projects', '/api/providers', '/api/models', '/api/models/available', '/api/tools', '/api/skills', '/api/agents', '/api/subagents'].includes(path)) return json({ items: [], total: 0 });
    unexpected.push({ path, body });
    return route.fulfill({ status: 501, contentType: 'application/json', body: '{"error":"Unexpected fixture API"}' });
  });
  await page.addInitScript(({ owner, openings }) => {
    const scopeId = 'browser-fixture-scope', intents = new Map(), states = new Map(), bridgeCalls = [], streams = [];
    let listener;
    const emit = event => { if (!listener) throw new Error('Browser subscription not ready'); listener({ scopeId, ...event }); };
    const intent = sessionId => ({ scopeId, sessionId, productSessionId: sessionId, tabId: sessionId, guestId: sessionId, generation: 1, partition: `persist:fixture-${sessionId}`, src: 'about:blank' });
    const activity = async (sessionId, url) => {
      const item = intents.get(sessionId) || intent(sessionId);
      intents.set(sessionId, item);
      emit({ type: 'guest-intent', sessionId, intent: item });
      const state = { sessionId, generation: 1, phase: 'ready', requestId: 0, url, title: `Fixture ${sessionId}`, loading: false, canGoBack: true, canGoForward: false, devtools: false };
      states.set(sessionId, state);
      emit({ type: 'state', sessionId, state });
      // Tool activity updates the guest projection without changing the user's dock selection.
      // Chromium's webview is inert. Supply both native page notifications after Surface initializes:
      // Surface republishes its own URL/title observations during later collapse and layout changes.
      // This does not execute a native guest or load the fixture URL.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const guest = [...document.querySelectorAll('webview')].find(node => node.getAttribute('partition') === item.partition);
      if (!guest) throw new Error(`Renderer guest not materialized for ${sessionId}`);
      guest.dispatchEvent(Object.assign(new Event('did-navigate'), { url }));
      guest.dispatchEvent(Object.assign(new Event('page-title-updated'), { title: state.title }));
    };
    window.__browserFixture = { bridgeCalls, streams, activity, emit, ready: false };
    window.anywhereDesktop = {
      platform: 'darwin', onNotifyClicked: () => () => {}, notify: () => {},
      browser: {
        onBrowserEvent: callback => { listener = callback; return () => { listener = null; }; },
        guestUserScope: async userId => { if (userId !== owner) throw new Error('Unexpected fixture owner'); return { userId, scopeId }; },
        guestSnapshot: async () => { window.__browserFixture.ready = true; return { scopeId, intents: [...intents.values()], states: [...states.values()], surfaceRequests: [] }; },
        guestIntent: async sessionId => { bridgeCalls.push({ method: 'guestIntent', sessionId }); const item = intent(sessionId); intents.set(sessionId, item); return item; },
        guestPanelActive: async (sessionId, generation, active) => { bridgeCalls.push({ method: 'guestPanelActive', sessionId, generation, active }); },
        guestControl: async (sessionId, generation, action) => { bridgeCalls.push({ method: 'guestControl', sessionId, generation, action }); },
        guestNavigate: async (sessionId, generation, url) => { bridgeCalls.push({ method: 'guestNavigate', sessionId, generation, url }); },
        credentialList: async () => { bridgeCalls.push({ method: 'credentialList' }); return []; },
        previewStart: async () => { bridgeCalls.push({ method: 'previewStart' }); return null; }, previewStop: async () => {},
      },
    };
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      if (url.origin !== location.origin || url.pathname !== '/api/sessions/updates/subscribe') return originalFetch(input, init);
      const body = JSON.parse(init.body);
      const opening = openings[body.session_id];
      if (init.method !== 'POST' || !opening || opening.snapshot.agent_id !== body.agent_id
        || opening.observation_cursor !== body.observation_cursor) return originalFetch(input, init);
      const record = { ...body, aborted: false };
      streams.push(record);
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
        init.signal?.addEventListener('abort', () => { record.aborted = true; try { controller.close(); } catch {} }, { once: true });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    };
  }, { owner, openings });
  await page.goto(`${origin}/#/chat/${P}`);
  await page.waitForFunction(() => window.__browserFixture.ready && window.__browserFixture.streams.some(s => s.session_id === 'ps_x'));
  // Exercise real dock controls: tool activity must preserve both collapse and tab choices.
  const workspaceToggle = page.getByRole('button', { name: /收起侧栏|展开侧栏|Collapse sidebar|Expand sidebar/, exact: true });
  const address = page.getByRole('textbox', { name: /浏览器地址|Browser address/ });
  const subagentEmpty = page.getByText(/^(没有进行中的子代理|No subagent is running)$/);
  async function collapseRight() {
    if (await workspaceToggle.getAttribute('aria-expanded') === 'true') await workspaceToggle.click();
    assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false');
  }
  async function selectSubagents() {
    if (await workspaceToggle.getAttribute('aria-expanded') !== 'true') await workspaceToggle.click();
    const tab = page.getByRole('tab', { name: /^(子智能体|Subagents)$/ });
    if (await tab.count()) await tab.click();
    else {
      const card = page.getByRole('button', { name: /^(子智能体|Subagents)$/ });
      if (await card.isVisible()) await card.click();
      else {
        await page.getByRole('button', { name: /^(新建标签页|New tab)$/ }).click();
        await page.getByRole('button', { name: /^(子智能体|Subagents)$/ }).click();
      }
    }
    await subagentEmpty.waitFor({ state: 'visible' });
  }
  async function openBrowser(sessionId = P) {
    if (await workspaceToggle.getAttribute('aria-expanded') !== 'true') await workspaceToggle.click();
    await page.getByRole('tab', { name: `Fixture ${sessionId}`, exact: true }).click();
    await address.waitFor({ state: 'visible' });
  }
  await selectSubagents();
  await collapseRight();
  // A state keyed by a raw engine ID has no product-scoped intent and must not create a guest.
  await page.evaluate(E => window.__browserFixture.emit({ type: 'state', sessionId: E, state: { sessionId: E, generation: 1, url: 'https://engine.fixture.invalid/', loading: false } }), E);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false');
  await page.evaluate(P => window.__browserFixture.activity(P, 'https://p.fixture.invalid/main'), P);
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false', 'current P tool activity does not expand a collapsed sidebar');
  assert.equal(await address.isVisible(), false);
  await workspaceToggle.click();
  await subagentEmpty.waitFor({ state: 'visible' });
  assert.equal(await address.isVisible(), false, 'expansion restores the selected subagent tab after tool activity');
  await openBrowser();
  assert.equal(await address.inputValue(), 'https://p.fixture.invalid/main', 'manual Browser selection shows the current pushed URL');
  await page.getByRole('button', { name: /刷新页面|Reload page/ }).click();
  assert.deepEqual(await page.evaluate(() => window.__browserFixture.bridgeCalls.filter(c => c.method === 'guestControl').at(-1)), { method: 'guestControl', sessionId: P, generation: 1, action: 'reload' });
  const guest = page.locator('webview');
  await guest.waitFor({ state: 'attached' });
  const partition = await guest.getAttribute('partition');
  await guest.evaluate(node => { window.__originalBrowserGuest = node; });
  // A subagent uses the same product-scoped intent/state contract (no agent ID in that contract).
  await selectSubagents();
  await page.evaluate(P => window.__browserFixture.activity(P, 'https://p.fixture.invalid/child'), P);
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await subagentEmpty.isVisible(), true, 'child-shaped tool activity does not switch an expanded dock away from its existing tab');
  assert.equal(await address.isVisible(), false);
  await openBrowser();
  assert.equal(await address.inputValue(), 'https://p.fixture.invalid/child');
  await collapseRight();
  await page.evaluate(P => window.__browserFixture.activity(P, 'https://p.fixture.invalid/collapsed-child'), P);
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false', 'tool activity also preserves collapse when Browser was selected');
  await workspaceToggle.click();
  await address.waitFor({ state: 'visible' });
  assert.equal(await address.inputValue(), 'https://p.fixture.invalid/collapsed-child', 'manual expansion restores the Browser tab and latest URL');
  assert.equal(await guest.count(), 1, 'main and child product P events materialize one renderer guest');
  assert.equal(await guest.getAttribute('partition'), partition);
  assert.equal(await guest.evaluate(node => node === window.__originalBrowserGuest), true, 'child activity preserves the same guest node');
  assert.equal(await page.evaluate(() => window.__browserFixture.bridgeCalls.filter(c => c.method === 'guestIntent').length), 0, 'pushed intent avoids creating any alternate guest');
  // New/get use an explicit product-session focus event, distinct from passive navigation/state.
  await collapseRight();
  await page.evaluate(P => window.__browserFixture.emit({ type: 'tab-focus', sessionId: P, tabId: P }), P);
  await address.waitFor({ state: 'visible' });
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'true', 'foreground tab-focus expands and selects its actual page');
  assert.equal(await page.locator('.browser-thumb').count(), 0, 'conversation thumbnail is retired');
  assert.equal(await page.evaluate(() => window.__browserFixture.bridgeCalls.filter(c => c.method === 'previewStart').length), 0, 'conversation does not start a preview producer');
  // Persist P's own collapsed preference before leaving. Returning to it must not confuse a
  // legitimate saved expansion with a replay of the background focus emitted while Q is current.
  await collapseRight();
  // Switch using the real router; Q must neither display nor operate P.
  await page.evaluate(Q => { location.hash = `/chat/${Q}`; }, Q);
  await page.waitForFunction(() => window.__browserFixture.streams.some(s => s.session_id === 'ps_q' && !s.aborted));
  await selectSubagents();
  await collapseRight();
  await page.evaluate(async P => {
    await window.__browserFixture.activity(P, 'https://p.fixture.invalid/background');
    window.__browserFixture.emit({ type: 'tab-focus', sessionId: P, tabId: P });
  }, P);
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false', 'background P focus cannot expand current Q');
  await page.evaluate(Q => window.__browserFixture.activity(Q, 'https://q.fixture.invalid/current'), Q);
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false', 'current Q tool activity also leaves the sidebar collapsed');
  await workspaceToggle.click();
  await subagentEmpty.waitFor({ state: 'visible' });
  assert.equal(await address.isVisible(), false, 'Q retains its own selected tab after P and Q activity');
  await openBrowser(Q);
  assert.equal(await address.inputValue(), 'https://q.fixture.invalid/current');
  await page.evaluate(P => window.__browserFixture.activity(P, 'https://p.fixture.invalid/late-child'), P);
  assert.equal(await address.inputValue(), 'https://q.fixture.invalid/current', 'late P child-shaped activity cannot replace visible Q address');
  await page.getByRole('button', { name: /刷新页面|Reload page/ }).click();
  assert.deepEqual(await page.evaluate(() => window.__browserFixture.bridgeCalls.filter(c => c.method === 'guestControl').at(-1)), { method: 'guestControl', sessionId: Q, generation: 1, action: 'reload' });
  assert.equal(await guest.count(), 2, 'P and Q retain separate renderer guest nodes');
  const projection = await page.evaluate(async () => {
    const { browserGuestIntents } = await import('/src/composables/useEmbeddedBrowser.ts');
    return [...browserGuestIntents.keys()].sort();
  });
  assert.deepEqual(projection, [Q, P].sort(), 'no engine/child guest key is introduced');
  await collapseRight();
  await page.evaluate(P => { location.hash = `/chat/${P}`; }, P);
  await page.waitForFunction(() => window.__browserFixture.streams.some(s => s.session_id === 'ps_x' && !s.aborted));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false', 'returning to P does not replay its discarded background focus');
  assert.equal(await page.locator('.browser-thumb').count(), 0);
  // Render the real settings route: retired general controls disappear while credential UI remains.
  await page.goto(`${origin}/#/settings/browser`);
  await page.reload();
  await page.getByRole('heading', { name: /^(登录凭据|Login credentials)$/, level: 3 }).waitFor({ state: 'visible' });
  await page.waitForFunction(() => window.__browserFixture.bridgeCalls.some(c => c.method === 'credentialList'));
  const settingsMain = page.getByRole('main');
  assert.equal(await settingsMain.getByRole('heading', { name: /^(浏览器|Browser)$/, level: 2 }).isVisible(), true);
  assert.equal(await settingsMain.getByRole('heading', { name: /^(常规|General)$/ }).count(), 0, 'retired browser general section is absent');
  assert.equal(await settingsMain.getByText(/^(智能体操作时自动聚焦浏览器|Focus the browser automatically while the agent works)$/).count(), 0);
  assert.equal(await settingsMain.getByRole('heading', { name: /^(内置浏览器|Built-in browser)$/ }).isVisible(), true);
  assert.equal(await settingsMain.getByText(/^(启用内置浏览器|Enable the built-in browser)$/).isVisible(), true);
  assert.equal(await settingsMain.getByRole('switch').count(), 1, 'only the built-in browser master switch remains');
  assert.equal(await settingsMain.getByRole('button', { name: /^(从 Chrome 导入|Import from Chrome)$/ }).isVisible(), true);
  assert.equal(await settingsMain.getByRole('button', { name: /^(添加凭据|Add credential)$/ }).isVisible(), true);
  assert(calls.some(c => c.path === '/api/engine-connections'));
  assert(calls.some(c => c.path === '/api/sessions/timeline/read' && c.body.session_id === P));
  assert(calls.some(c => c.path === '/api/sessions/timeline/read' && c.body.session_id === Q));
  assert(!calls.some(c => c.body.session_id === E), 'renderer HTTP calls retain product session IDs');
  assert.deepEqual(unexpected, []); assert.deepEqual(external, []); assert.deepEqual(errors, []);
  console.log('PASS renderer desktop-event fixture: P≠E; passive intent/state preserve collapse and selection; explicit foreground tab-focus reveals its real page; background focus never replays; retired thumbnails start no previews; flat dock selection, P/Q isolation, guest reuse and Browser settings remain valid. HTTP MCP authentication/native guest execution NOT covered.');
} catch (error) {
  console.error({ unexpected, errors, external, calls: calls.slice(-12) });
  throw error;
} finally {
  await browser.close();
}
