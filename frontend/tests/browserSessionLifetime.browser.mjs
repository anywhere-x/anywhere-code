// Renderer integration: real Vite App / ChatView / BrowserPanel / BrowserGuestSurface.
// The desktop bridge and native webview notifications below are contract fixtures only.
// This does not execute Electron guests, Main preview timers, or an in-flight agent operation.
// Run with an isolated Vite server: VITE_BACKEND_URL=http://127.0.0.1:1.
import { idleSessionStatus, fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { observationOpening } from './fixtures/sessionObservation.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:19338';
const executablePath = process.env.EXECUTABLE_PATH || process.env.PLAYWRIGHT_EXECUTABLE_PATH;
const { initial } = JSON.parse(await readFile(new URL('./fixtures/timeline-sse-mix.json', import.meta.url), 'utf8'));
const A = 'ps_lifetime_a', B = 'ps_lifetime_b', owner = 'browser-session-lifetime-fixture';
const timestamp = '2026-11-12T00:00:00Z';
const connection = { connection_id: 'builtin', owner_user_id: owner, name: 'Fixture engine', kind: 'builtin_local', endpoint: 'http://127.0.0.1:1', deployment_id: 'fixture-deployment', product_id: 'fixture-product', connection_revision: '1', product_auth_version: '1', product_key_version: '1', state: 'active', credential_configured: true, configuration_sharing_allowed: true, created_at: timestamp, updated_at: timestamp };
const sessions = [A, B].map(id => ({ id, binding_state: 'bound', connection_id: connection.connection_id, deployment_id: connection.deployment_id, product_id: connection.product_id, engine_session_id: `engine_${id}`, agent_id: 'main', title: `Browser lifetime ${id}`, group_name: null, project_id: null, project_path: null, pinned: 0, archived: 0, created_at: timestamp, updated_at: timestamp, workspaces: [], active_workspace_id: '' }));
const openings = Object.fromEntries(sessions.map(({ id, agent_id }) => [
  id, observationOpening(id, agent_id, { agent: initial.agent }),
]));
const unexpected = [], errors = [], external = [], failures = [], checkpoints = [];
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
let page;
try {
  page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'zh-CN' });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  // Fail closed: never contact real user services or navigate external pages.
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) { external.push(request.url()); return route.abort(); }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const path = url.pathname, body = request.postData() ? request.postDataJSON() : {};
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/api/auth/me') return json({ authEnabled: false, user: { userId: owner, username: owner, displayName: 'Fixture' } });
    if (path === '/api/engine-connections') return json({ connections: [connection] });
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, sessions);
    if (path === '/api/sessions/status') return json({ items: sessions.map(idleSessionStatus), server_time: timestamp });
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
    return route.fulfill({ status: 501, contentType: 'application/json', body: '{"error":"Unexpected lifetime fixture API"}' });
  });
  await page.addInitScript(({ owner, openings, A, B }) => {
    const scopeId = 'browser-lifetime-scope', bridgeCalls = [], streams = [], removals = [], releases = [];
    const intents = new Map(), states = new Map(), requests = new Map(), previews = new Map(), nodes = new Map();
    let listener, nextWebContentsId = 100;
    const ids = new WeakMap();
    const record = (method, value) => bridgeCalls.push({ method, ...structuredClone(value) });
    const emit = event => { if (!listener) throw new Error('Browser subscription not ready'); listener({ scopeId, ...event }); };
    const intent = sessionId => ({ scopeId, sessionId, productSessionId: sessionId, tabId: sessionId, guestId: sessionId, generation: 1, partition: `persist:lifetime-${sessionId}`, src: 'about:blank' });
    const state = (sessionId, url) => ({ sessionId, generation: 1, phase: 'ready', requestId: 0, url, title: `Lifetime ${sessionId}`, loading: false, canGoBack: false, canGoForward: false, devtools: false });
    const aIntent = intent(A);
    intents.set(A, aIntent);
    states.set(A, state(A, 'https://a.fixture.invalid/original'));
    requests.set(A, { sessionId: A, generation: 1, leaseId: 'agent-a-viewport', requestId: 41, kind: 'agent', persistent: true, viewport: { width: 1234, height: 777 } });
    // Chromium treats webview as an inert element. Only supply the native methods consumed by
    // Surface attachment/status; actual Surface listeners, geometry and reveal still run normally.
    for (const [name, implementation] of Object.entries({
      getWebContentsId() { if (!ids.has(this)) ids.set(this, ++nextWebContentsId); return ids.get(this); },
      canGoBack() { return false; }, canGoForward() { return false; }, isDevToolsOpened() { return false; },
    })) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value: implementation });
    new MutationObserver(records => {
      for (const mutation of records) for (const node of mutation.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        for (const guest of [node, ...node.querySelectorAll('webview')]) {
          if (guest.localName === 'webview') removals.push({ partition: guest.getAttribute('partition') });
        }
      }
    }).observe(document, { subtree: true, childList: true });
    const navigateNotification = async (sessionId, url) => {
      const pageState = state(sessionId, url);
      states.set(sessionId, pageState);
      emit({ type: 'state', sessionId, state: pageState });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const guest = [...document.querySelectorAll('webview')].find(el => el.getAttribute('partition') === intents.get(sessionId)?.partition);
      if (!guest) throw new Error(`Missing renderer guest for ${sessionId}`);
      // The inert webview supplies no native notifications of its own. Surface retains these
      // observations and republishes them during hide/reveal and viewport stability reports.
      guest.dispatchEvent(Object.assign(new Event('did-navigate'), { url }));
      guest.dispatchEvent(Object.assign(new Event('page-title-updated'), { title: pageState.title }));
    };
    window.__lifetime = { bridgeCalls, streams, removals, releases, nodes, ready: false, emit, async open(sessionId, url) {
      const item = intents.get(sessionId) || intent(sessionId);
      intents.set(sessionId, item);
      states.set(sessionId, state(sessionId, url));
      emit({ type: 'guest-intent', sessionId, intent: item });
      emit({ type: 'state', sessionId, state: states.get(sessionId) });
      await navigateNotification(sessionId, url);
    }, navigateNotification };
    window.anywhereDesktop = {
      platform: 'darwin', onNotifyClicked: () => () => {}, notify: () => {},
      browser: {
        onBrowserEvent: callback => { listener = callback; return () => { listener = null; }; },
        guestUserScope: async userId => { if (userId !== owner) throw new Error('Unexpected fixture owner'); return { userId, scopeId }; },
        guestSnapshot: async () => { window.__lifetime.ready = true; return { scopeId, intents: [...intents.values()], states: [...states.values()], surfaceRequests: [...requests.values()] }; },
        guestIntent: async sessionId => { record('guestIntent', { sessionId }); const item = intents.get(sessionId) || intent(sessionId); intents.set(sessionId, item); return item; },
        guestAttach: async attachment => { record('guestAttach', attachment); return { ready: true, generation: attachment.generation }; },
        guestPanelActive: async (sessionId, generation, active) => { record('guestPanelActive', { sessionId, generation, active }); },
        guestSurfaceStable: async stable => {
          record('guestSurfaceStable', stable);
          if (intents.get(stable.sessionId)?.generation !== stable.generation) throw new Error('Stale fixture surface generation');
          // Match Main's surfaceStable panel branch: ordinary stability never releases a lease;
          // an accepted explicit takeover releases only this session/generation's persistent lease.
          if (stable.kind === 'panel' && stable.takeover === true) {
            const lease = requests.get(stable.sessionId);
            if (lease?.persistent && lease.sessionId === stable.sessionId && lease.generation === stable.generation) {
              const release = { type: 'guest-surface-release', sessionId: lease.sessionId, generation: lease.generation, leaseId: lease.leaseId, requestId: lease.requestId };
              const current = requests.get(release.sessionId);
              if (current?.generation === release.generation && current.leaseId === release.leaseId && current.requestId === release.requestId) requests.delete(release.sessionId);
              releases.push(release);
              emit(release);
            }
          }
          return true;
        },
        guestControl: async (sessionId, generation, action) => { record('guestControl', { sessionId, generation, action }); },
        guestNavigate: async (sessionId, generation, url) => { record('guestNavigate', { sessionId, generation, url }); await navigateNotification(sessionId, url); },
        previewStart: async (sessionId, generation, options) => {
          record('previewStart', { sessionId, generation, options });
          if (!previews.has(sessionId)) previews.set(sessionId, { sessionId, generation, leaseId: `preview-${sessionId}`, requestId: 51, kind: 'preview', persistent: true, viewport: requests.get(sessionId)?.viewport || options?.viewport || { width: 1280, height: 800 } });
          return previews.get(sessionId);
        },
        previewStop: async (sessionId, generation, leaseId) => { record('previewStop', { sessionId, generation, leaseId }); },
        destroy: async sessionId => { record('destroy', { sessionId }); },
        guestDetach: async (...args) => { record('guestDetach', { args }); },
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
      const stream = { ...body, aborted: false };
      streams.push(stream);
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
        init.signal?.addEventListener('abort', () => { stream.aborted = true; try { controller.close(); } catch {} }, { once: true });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    };
  }, { owner, openings, A, B });
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  async function check(name, run) {
    try { await run(); checkpoints.push(name); } catch (error) { failures.push({ name, message: error.message }); }
  }
  const guestA = () => page.locator(`webview[partition="persist:lifetime-${A}"]`);
  const address = () => page.getByRole('textbox', { name: /浏览器地址|Browser address/ });
  const takeovers = () => page.evaluate(A => window.__lifetime.bridgeCalls.filter(c => c.method === 'guestSurfaceStable' && c.sessionId === A && c.takeover === true), A);
  async function waitTakeover(count, width, height) {
    await page.waitForFunction(({ A, count, width, height }) => {
      const calls = window.__lifetime.bridgeCalls.filter(c => c.method === 'guestSurfaceStable' && c.sessionId === A && c.takeover === true);
      return calls.length >= count && calls.at(-1)?.viewport.width === width && calls.at(-1)?.viewport.height === height;
    }, { A, count, width, height });
  }
  async function revealed(sessionId) {
    await page.waitForFunction(sessionId => [...document.querySelectorAll('webview')].some(node => node.getAttribute('partition') === `persist:lifetime-${sessionId}` && node.getAttribute('aria-hidden') === 'false'), sessionId);
  }
  const toggle = () => page.getByRole('button', { name: /收起侧栏|展开侧栏|Collapse sidebar|Expand sidebar/, exact: true });
  let currentSessionId = A;
  async function setPanel(expanded) {
    if ((await toggle().getAttribute('aria-expanded') === 'true') !== expanded) await toggle().click();
    if (expanded) await page.getByRole('tab', { name: `Lifetime ${currentSessionId}`, exact: true }).click();
    await settle();
    assert.equal(await toggle().getAttribute('aria-expanded'), String(expanded));
  }
  async function routeChat(sessionId) {
    currentSessionId = sessionId;
    await page.evaluate(sessionId => { location.hash = `/chat/${sessionId}`; }, sessionId);
    await page.waitForFunction(sessionId => window.__lifetime.streams.some(s => s.session_id === sessionId && !s.aborted), sessionId);
    await settle();
  }
  async function invariant(name, width = 1234, height = 777) {
    await settle();
    await check(`${name}: A DOM/partition/logical viewport`, async () => {
      assert.equal(await guestA().count(), 1, 'exactly one A guest stays attached');
      assert.deepEqual(await guestA().evaluate(node => ({ same: node === window.__lifetime.nodes.get('A'), connected: node.isConnected, width: getComputedStyle(node).width, height: getComputedStyle(node).height })), { same: true, connected: true, width: `${width}px`, height: `${height}px` });
      assert.deepEqual(await page.evaluate(() => window.__lifetime.removals), [], 'no guest DOM removal, including a transient remove/reinsert');
    });
    await check(`${name}: retired thumbnail and no renderer lifetime teardown`, async () => {
      assert.equal(await page.locator('.browser-thumb').count(), 0, 'conversation thumbnails remain retired across routes and collapse');
      assert.deepEqual(await page.evaluate(() => window.__lifetime.bridgeCalls.filter(c => ['previewStart', 'previewStop', 'destroy', 'guestDetach'].includes(c.method))), [], 'panel and route changes neither start thumbnail previews nor tear down session resources');
      assert.equal(await page.evaluate(A => window.__lifetime.bridgeCalls.filter(c => c.method === 'guestAttach' && c.sessionId === A).length, A), 1, 'A attaches once throughout this renderer lifetime');
    });
  }
  await page.goto(`${origin}/#/chat/${A}`);
  await page.waitForFunction(() => window.__lifetime.ready && window.__lifetime.streams.some(s => s.session_id === 'ps_lifetime_a'));
  await guestA().waitFor({ state: 'attached' });
  await page.waitForFunction(A => window.__lifetime.bridgeCalls.some(c => c.method === 'guestAttach' && c.sessionId === A), A);
  await guestA().evaluate(node => { window.__lifetime.nodes.set('A', node); });
  await setPanel(false);
  await page.evaluate(A => window.__lifetime.navigateNotification(A, 'https://a.fixture.invalid/original'), A);
  await check('A state update preserves the collapsed sidebar', async () => {
    assert.equal(await toggle().getAttribute('aria-expanded'), 'false');
    assert.equal(await address().isVisible(), false);
  });
  await invariant('A collapsed without thumbnail');
  await page.evaluate(A => window.__lifetime.emit({ type: 'tab-focus', sessionId: A, tabId: A }), A);
  await address().waitFor({ state: 'visible' });
  await revealed(A);
  await check('foreground tab-focus reveals the existing page without creating or taking over its lease', async () => {
    assert.equal(await toggle().getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await takeovers(), []);
    assert.equal(await page.evaluate(() => window.__lifetime.bridgeCalls.filter(c => c.method === 'guestIntent').length), 0);
  });
  await invariant('A expanded');
  await setPanel(false);
  await invariant('A collapsed again');
  await routeChat(B);
  await setPanel(false);
  await invariant('switch to B');
  await page.evaluate(B => window.__lifetime.open(B, 'https://b.fixture.invalid/initial'), B);
  await check('B intent/state activity preserves the collapsed sidebar', async () => {
    assert.equal(await toggle().getAttribute('aria-expanded'), 'false');
    assert.equal(await address().isVisible(), false);
  });
  await invariant('B activity while collapsed');
  await setPanel(true);
  await address().waitFor({ state: 'visible' });
  await revealed(B);
  await check('manual Browser selection reveals B', async () => assert.equal(await address().inputValue(), 'https://b.fixture.invalid/initial'));
  await page.getByRole('button', { name: /^(新建标签页|New tab)$/ }).click();
  await page.getByRole('button', { name: /^(子智能体|Subagents)$/ }).click();
  const subagentEmpty = page.getByText(/^(没有进行中的子代理|No subagent is running)$/);
  await subagentEmpty.waitFor({ state: 'visible' });
  await page.evaluate(B => window.__lifetime.open(B, 'https://b.fixture.invalid/updated'), B);
  await check('B activity preserves the selected expanded tab', async () => {
    assert.equal(await toggle().getAttribute('aria-expanded'), 'true');
    assert.equal(await subagentEmpty.isVisible(), true);
    assert.equal(await address().isVisible(), false);
  });
  await invariant('B activity on another tab');
  await setPanel(true);
  await revealed(B);
  await check('manual return to Browser shows B latest state', async () => assert.equal(await address().inputValue(), 'https://b.fixture.invalid/updated'));
  await address().fill('https://b.fixture.invalid/navigated');
  await address().press('Enter');
  await page.waitForFunction(B => window.__lifetime.bridgeCalls.some(c => c.method === 'guestNavigate' && c.sessionId === B && c.url === 'https://b.fixture.invalid/navigated'), B);
  await check('B navigation is isolated', async () => {
    assert.equal(await address().inputValue(), 'https://b.fixture.invalid/navigated');
    assert.deepEqual(await page.evaluate(() => window.__lifetime.bridgeCalls.filter(c => c.method === 'guestNavigate').map(c => c.sessionId)), [B]);
  });
  await invariant('B navigation');
  await page.evaluate(() => { location.hash = '/settings/appearance'; });
  await page.getByRole('heading', { name: /外观|Appearance/ }).waitFor({ state: 'visible' });
  await invariant('settings route');
  await routeChat(A);
  await setPanel(true);
  await address().waitFor({ state: 'visible' });
  await check('return A preserves its address', async () => assert.equal(await address().inputValue(), 'https://a.fixture.invalid/original'));
  await invariant('return A');
  await page.setViewportSize({ width: 1380, height: 860 });
  await invariant('automatic window layout');
  await check('automatic layout and route restoration do not take over agent viewport', async () => {
    assert.deepEqual(await takeovers(), []);
    assert.deepEqual(await page.evaluate(() => window.__lifetime.releases), [], 'nonexplicit stable reports never release the persistent agent lease');
    const stable = await page.evaluate(A => window.__lifetime.bridgeCalls.filter(c => c.method === 'guestSurfaceStable' && c.sessionId === A), A);
    assert.ok(stable.length > 0, 'actual Surface must report stability');
    assert.ok(stable.every(c => c.viewport.width === 1234 && c.viewport.height === 777), JSON.stringify(stable));
  });
  // One deliberate size control change grants takeover. Its revision must not be replayed by
  // ResizeObserver, fit scaling, zoom selection, remounting the panel, or hiding the surface.
  await page.getByRole('button', { name: /切换为固定尺寸|Switch to fixed-size layout/ }).click();
  await page.waitForFunction(A => window.__lifetime.bridgeCalls.some(c => c.method === 'guestSurfaceStable' && c.sessionId === A && c.takeover === true && c.viewport.width === 1280 && c.viewport.height === 800), A);
  await invariant('explicit fixed size', 1280, 800);
  const fixedTakeovers = (await takeovers()).length;
  await check('explicit fixed size takes over once', async () => {
    assert.equal(fixedTakeovers, 1);
    assert.deepEqual(await page.evaluate(() => window.__lifetime.releases), [{ type: 'guest-surface-release', sessionId: A, generation: 1, leaseId: 'agent-a-viewport', requestId: 41 }]);
  });
  await page.getByRole('combobox', { name: /视口尺寸|Browser viewport size/ }).press('Enter');
  await page.getByRole('option', { name: '1440 × 900', exact: true }).click();
  await page.waitForFunction(A => window.__lifetime.bridgeCalls.some(c => c.method === 'guestSurfaceStable' && c.sessionId === A && c.takeover === true && c.viewport.width === 1440 && c.viewport.height === 900), A);
  await invariant('explicit viewport preset', 1440, 900);
  const presetTakeovers = (await takeovers()).length;
  await check('one size change produces one new takeover', async () => assert.equal(presetTakeovers, fixedTakeovers + 1));
  await page.getByRole('combobox', { name: /浏览器页面缩放|Browser page zoom/ }).press('Enter');
  await page.getByRole('option', { name: '100%', exact: true }).click();
  await invariant('display zoom preserves logical size', 1440, 900);
  await page.getByRole('combobox', { name: /浏览器页面缩放|Browser page zoom/ }).press('Enter');
  await page.getByRole('option', { name: /适应面板|Fit panel/ }).click();
  await page.setViewportSize({ width: 1520, height: 920 });
  await invariant('fit and automatic layout preserve explicit logical size', 1440, 900);
  await setPanel(false);
  await invariant('hidden surface retains explicit logical size', 1440, 900);
  await setPanel(true);
  await revealed(A);
  await invariant('expanded surface retains explicit logical size', 1440, 900);
  await check('zoom, fit, layout and expansion do not replay takeover revision', async () => assert.equal((await takeovers()).length, presetTakeovers));
  await page.getByRole('combobox', { name: /视口尺寸|Browser viewport size/ }).press('Enter');
  await page.getByRole('option', { name: /自定义|Custom/ }).click();
  await waitTakeover(presetTakeovers + 1, 1280, 800);
  await page.getByRole('spinbutton', { name: /自定义视口宽度|Custom viewport width/ }).fill('1560');
  await page.getByRole('spinbutton', { name: /自定义视口宽度|Custom viewport width/ }).press('Tab');
  await waitTakeover(presetTakeovers + 2, 1560, 800);
  await page.getByRole('spinbutton', { name: /自定义视口高度|Custom viewport height/ }).fill('940');
  await page.getByRole('spinbutton', { name: /自定义视口高度|Custom viewport height/ }).press('Tab');
  await waitTakeover(presetTakeovers + 3, 1560, 940);
  await invariant('custom width and height controls', 1560, 940);
  const customTakeovers = (await takeovers()).length;
  await check('custom selection, width and height each take over once', async () => assert.equal(customTakeovers, presetTakeovers + 3));
  await page.evaluate(() => { location.hash = '/settings/appearance'; });
  await page.getByRole('heading', { name: /外观|Appearance/ }).waitFor({ state: 'visible' });
  await invariant('custom logical viewport retained in settings', 1560, 940);
  await routeChat(A);
  await setPanel(true);
  await revealed(A);
  await invariant('custom logical viewport retained after panel remount', 1560, 940);
  await check('restoring stored size does not replay a user change', async () => assert.equal((await takeovers()).length, customTakeovers));
  await check('fixture traffic and renderer errors', async () => { assert.deepEqual(unexpected, []); assert.deepEqual(external, []); assert.deepEqual(errors, []); });
  assert.deepEqual(failures, [], JSON.stringify({ checkpoints, failures }, null, 2));
  console.log(JSON.stringify({ result: 'PASS', checkpoints, boundary: 'Renderer with bridge/native notification fixtures; no Electron native guest, Main timer, or in-flight agent execution.' }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ unexpected, errors, external, checkpoints, failures, bridgeCalls: page ? await page.evaluate(() => window.__lifetime?.bridgeCalls).catch(() => []) : [] }, null, 2));
  throw error;
} finally {
  await browser.close();
}
