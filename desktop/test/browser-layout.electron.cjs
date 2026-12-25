// Native source regression: node desktop/test/run-browser-app.cjs browser-layout.electron.cjs
// The existing Playwright launcher still gets its blank window with a anywhere-browser-layout-* profile.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow } = require('electron');
const profile = process.env.ANYWHERE_TEST_PROFILE;
if (!profile) throw new Error('ANYWHERE_TEST_PROFILE is required for browser layout Electron tests');
for (const key of ['userData', 'sessionData']) app.setPath(key, profile);
app.setPath('cache', path.join(profile, 'cache'));

if (!path.basename(profile).startsWith('anywhere-electron-e2e-')) {
  app.whenReady().then(() => {
    const window = new BrowserWindow({ width: 1600, height: 1100, show: false, webPreferences: { webviewTag: true, contextIsolation: true } });
    window.loadURL('about:blank');
  });
} else {
  assert.equal(fs.realpathSync(profile), profile);
  for (const flag of ['use-mock-keychain', 'disable-background-networking', 'disable-component-update', 'no-proxy-server']) app.commandLine.appendSwitch(flag);
  app.on('window-all-closed', () => {});
  const root = path.resolve(__dirname, '../../frontend');
  const errors = [], blocked = [], evidence = [];
  let server, win, origin = '';
  app.on('session-created', session => {
    session.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
    session.webRequest.onBeforeRequest((details, reply) => {
      const allowed = details.url.startsWith(origin + '/') || details.url.startsWith(origin.replace('http:', 'ws:') + '/') || /^(about:|data:|blob:)/.test(details.url);
      if (!allowed) blocked.push(details.url);
      reply({ cancel: !allowed });
    });
  });
  const entry = String.raw`
import { createApp, h, reactive, nextTick, watch } from 'vue';
import { createPinia } from 'pinia';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
import '/src/styles/common.css';
import '/src/styles/theme/light.css';
import BrowserPanel from '/src/components/workspace/BrowserPanel.vue';
import BrowserGuestSurfaceHost from '/src/components/workspace/BrowserGuestSurfaceHost.vue';
import { i18n } from '/src/i18n/index.ts';
import { adoptUserScope } from '/src/utils/userScope.ts';
import { appStorage } from '/src/utils/appStorage.ts';
import { browserFocusRequest, browserGuestStates, browserGuestSurfaceRequests, refreshBrowserSnapshot } from '/src/composables/useEmbeddedBrowser.ts';
import { browserGuestPlacements } from '/src/composables/browserGuestPlacement.ts';
const observations = new Map();
const NativeObserver = window.ResizeObserver;
let observationCallbacks = 0;
window.ResizeObserver = class extends NativeObserver {
  constructor(callback) { super((entries, observer) => { observationCallbacks++; callback(entries, observer); }); observations.set(this, new Set()); }
  observe(target, options) { observations.get(this).add(target); super.observe(target, options); }
  unobserve(target) { observations.get(this).delete(target); super.unobserve(target); }
  disconnect() { observations.get(this).clear(); super.disconnect(); }
};
const state = reactive({ left: 200, top: 100, inset: 10, active: true, collapsed: false, selected: 'layout-guest' });
const intent = { sessionId: 'layout-guest', productSessionId: 'layout-session', tabId: 'layout-tab', guestId: 'layout-guest', scopeId: 'fixture-scope', generation: 1, partition: 'persist:layout-fixture', src: 'about:blank' };
const second = { ...intent, sessionId: 'layout-b', guestId: 'layout-b', tabId: 'layout-tab-b', generation: 4, partition: 'persist:layout-b' };
const intents = [intent, second];
watch(browserFocusRequest, request => { if (request?.sessionId === intent.productSessionId) {
  const tab = intents.find(item => item.tabId === request.tabId);
  if (tab) state.selected = tab.sessionId;
} });
const stableCalls = [], panelCalls = [], dragEvents = [];
let listener;
const emit = event => listener({ scopeId: intent.scopeId, ...event });
window.anywhereDesktop = { browser: {
  onBrowserEvent: callback => { listener = callback; return () => { listener = null; }; },
  guestUserScope: async userId => ({ userId, scopeId: intent.scopeId }),
  guestSnapshot: async () => ({ scopeId: intent.scopeId, intents, states: [], surfaceRequests: [] }),
  guestIntent: async sessionId => intents.find(item => item.sessionId === sessionId),
  guestAttach: async guest => ({ ready: true, generation: guest.generation }),
  guestPanelActive: async (...args) => { panelCalls.push(args); },
  guestSurfaceStable: async stable => {
    stableCalls.push(structuredClone(stable));
    const current = browserGuestSurfaceRequests.get(stable.sessionId);
    if (stable.takeover && current) emit({ type: 'guest-surface-release', sessionId: stable.sessionId, generation: current.generation, leaseId: current.leaseId, requestId: current.requestId });
    return true;
  },
  previewStop: async () => {},
} };
adoptUserScope('browser-layout-fixture');
appStorage.removeItem('anywhere.browser.viewport');
i18n.global.locale.value = 'zh-CN';
await refreshBrowserSnapshot();
function startDrag(event) {
  const initial = { x: event.clientX, y: event.clientY, left: state.left, top: state.top };
  document.body.classList.add('sp-dragging');
  dragEvents.push({ type: 'start', trusted: event.isTrusted, ...initial });
  const move = e => {
    if (e.buttons !== 1) return;
    state.left = initial.left + e.clientX - initial.x;
    state.top = initial.top + e.clientY - initial.y;
    dragEvents.push({ type: 'move', trusted: e.isTrusted, x: e.clientX, y: e.clientY, left: state.left, top: state.top });
  };
  const finish = e => {
    document.removeEventListener('pointermove', move);
    document.body.classList.remove('sp-dragging');
    dragEvents.push({ type: 'finish', trusted: e.isTrusted, x: e.clientX, y: e.clientY });
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', finish, { once: true });
}
const application = createApp({ setup: () => () => h('main', {}, [
  h('nav', { role: 'tablist' }, intents.map(item => h('button', { id: 'switch-' + item.sessionId, role: 'tab', 'aria-selected': state.selected === item.sessionId, onClick: () => state.selected = item.sessionId }, item.sessionId))),
  h('section', { id: 'board', style: { position: 'absolute', display: state.collapsed ? 'none' : 'block', visibility: state.active ? 'visible' : 'hidden', left: state.left + 'px', top: state.top + 'px', width: 'calc(100vw - ' + (state.left + 30) + 'px)', height: 'calc(100vh - ' + (state.top + 30) + 'px)' } }, intents.map(item =>
    h('section', { id: 'panel-' + item.sessionId, key: item.sessionId, style: { position: 'absolute', inset: 0, display: 'flex', visibility: state.active && state.selected === item.sessionId ? 'visible' : 'hidden' } }, [
      h(BrowserPanel, { sessionId: item.productSessionId, tabId: item.tabId, guestId: item.guestId, active: state.active && state.selected === item.sessionId, style: { padding: state.inset + 'px', '--radius-md': (state.inset + 2) + 'px' } }),
    ])
  )),
  h('div', { id: 'divider', role: 'separator', 'aria-label': 'Fixture split divider', onPointerdown: startDrag, style: { position: 'absolute', zIndex: 50, left: (state.left - 12) + 'px', top: (state.top - 30) + 'px', width: '12px', height: '20px', cursor: 'nwse-resize' } }),
  h(BrowserGuestSurfaceHost),
]) });
application.use(createPinia()); application.use(ElementPlus); application.use(i18n); application.mount('#app');
window.fixture = { state, stableCalls, panelCalls, dragEvents, placements: browserGuestPlacements, states: browserGuestStates, requests: browserGuestSurfaceRequests,
  observed: () => [...observations.values()].reduce((sum, targets) => sum + targets.size, 0),
  callbacks: () => observationCallbacks,
  lease: (leaseId, requestId, width, height, persistent) => emit({ type: 'guest-surface-request', sessionId: intent.sessionId, request: { sessionId: intent.sessionId, generation: intent.generation, leaseId, requestId, kind: 'agent', persistent, viewport: { width, height } } }),
  release: () => { const current = browserGuestSurfaceRequests.get(intent.sessionId); emit({ type: 'guest-surface-release', sessionId: intent.sessionId, generation: current.generation, leaseId: current.leaseId, requestId: current.requestId }); },
  focus: tabId => emit({ type: 'tab-focus', sessionId: intent.productSessionId, tabId }),
  unmount: () => application.unmount(), nextTick,
};
`;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const js = source => win.webContents.executeJavaScript(source, true);
  async function until(check, label) {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) { if (await check()) return; await sleep(25); }
    throw new Error('Timed out: ' + label + ': ' + JSON.stringify(await geometry()) + ': input ' + JSON.stringify(await js('JSON.parse(JSON.stringify({state: fixture.state, events: fixture.dragEvents}))')));
  }
  async function geometry() {
    return js(`(() => {
      const rect = element => element?.getBoundingClientRect().toJSON();
      const panel = document.querySelector('#panel-' + fixture.state.selected);
      const guest = document.querySelector('webview[partition="' + (fixture.state.selected === 'layout-guest' ? 'persist:layout-fixture' : 'persist:layout-b') + '"]');
      const surface = guest?.closest('.browser-guest-surface');
      return JSON.parse(JSON.stringify({ viewport: rect(panel?.querySelector('.bp-viewport')), anchor: rect(panel?.querySelector('.bp-stage')),
        surface: rect(surface), guest: rect(guest), frame: rect(guest?.shadowRoot?.querySelector('iframe')),
        logical: guest ? { width: guest.clientWidth, height: guest.clientHeight } : null, transform: guest ? getComputedStyle(guest).transform : null,
        projected: fixture.states.get(fixture.state.selected)?.cssSize, phase: surface?.dataset.phase,
        placement: fixture.placements.get(fixture.state.selected), reports: fixture.stableCalls.length, observers: fixture.observed() }));
    })()`);
  }
  function near(actual, expected, label) { assert.ok(Math.abs(actual - expected) <= 1, label + ': ' + actual + ' ~= ' + expected); }
  async function inspect(label, logical) {
    await until(async () => {
      const g = await geometry();
      if (!g.guest || !g.placement?.active || g.phase !== 'ready') return false;
      const expected = logical || { width: Math.round(g.viewport.width), height: Math.round(g.viewport.height) };
      const positioned = ['x', 'y', 'width', 'height'].every(dimension =>
        Math.abs(g.placement.rect[dimension] - g.anchor[dimension]) < .1 && Math.abs(g.surface[dimension] - g.anchor[dimension]) <= 1);
      const scale = logical ? Math.max(.01, Math.min(g.anchor.width / logical.width, g.anchor.height / logical.height)) : 1;
      return positioned && g.logical.width === expected.width && g.logical.height === expected.height
        && g.projected?.w === expected.width && g.projected?.h === expected.height
        && Math.abs(g.guest.width - expected.width * scale) <= 1 && Math.abs(g.guest.height - expected.height * scale) <= 1
        && Math.abs(g.frame?.width - g.guest.width) <= 1 && Math.abs(g.frame?.height - g.guest.height) <= 1;
    }, label);
    const g = await geometry();
    for (const dimension of ['x', 'y', 'width', 'height']) near(g.surface[dimension], g.anchor[dimension], label + ': host ' + dimension);
    if (!logical) {
      assert.equal(g.transform, 'matrix(1, 0, 0, 1, 0, 0)', label + ': fill uses one host CSS pixel per guest CSS pixel');
      for (const dimension of ['x', 'y', 'width', 'height']) {
        near(g.anchor[dimension], g.viewport[dimension], label + ': anchor fills content ' + dimension);
        near(g.guest[dimension], g.anchor[dimension], label + ': physical guest fills anchor ' + dimension);
        near(g.frame[dimension], g.anchor[dimension], label + ': native iframe fills anchor ' + dimension);
      }
    } else {
      const scale = Math.max(.01, Math.min(g.anchor.width / logical.width, g.anchor.height / logical.height));
      near(g.guest.width, logical.width * scale, label + ': fixed scaled width');
      near(g.guest.height, logical.height * scale, label + ': fixed scaled height');
      near(g.frame.width, g.guest.width, label + ': fixed native frame width');
      near(g.frame.height, g.guest.height, label + ': fixed native frame height');
    }
    let nativeViewport;
    await until(async () => {
      nativeViewport = await js(`(() => {
        const guest = document.querySelector('webview[partition="' + (fixture.state.selected === 'layout-guest' ? 'persist:layout-fixture' : 'persist:layout-b') + '"]');
        return guest.executeJavaScript('({ width: innerWidth, height: innerHeight, scale: visualViewport.scale })');
      })()`);
      return nativeViewport.width === g.logical.width && nativeViewport.height === g.logical.height && nativeViewport.scale === 1;
    }, label + ': actual guest CSS viewport catches up with logical dimensions');
    assert.deepEqual(nativeViewport, { ...g.logical, scale: 1 }, label + ': actual guest CSS viewport is unscaled and matches logical dimensions');
    evidence.push({ label, ...g, nativeViewport });
    return g;
  }
  async function clickLayout() {
    await js(`document.querySelector('#panel-' + fixture.state.selected).querySelector('.bp-action-group button').click()`);
  }
  async function resizeWindow(width, height) {
    win.setSize(width, height);
    const [contentWidth, contentHeight] = win.getContentSize();
    await until(() => js(`innerWidth === ${contentWidth} && innerHeight === ${contentHeight}`), 'native window content resized');
  }
  async function drag(dx, dy) {
    const p = await js(`(() => { const r = document.querySelector('#divider').getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2), left: fixture.state.left, top: fixture.state.top, eventCount: fixture.dragEvents.length }; })()`);
    // Deliver trusted input to the Chromium widget with an explicit pressed-button state.
    const debuggerClient = win.webContents.debugger;
    const mouse = event => debuggerClient.sendCommand('Input.dispatchMouseEvent', event);
    debuggerClient.attach('1.3');
    try {
      await mouse({ type: 'mouseMoved', x: p.x, y: p.y });
      await mouse({ type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
      for (let step = 1; step <= 5; step++) {
        await mouse({ type: 'mouseMoved', x: Math.round(p.x + dx * step / 5), y: Math.round(p.y + dy * step / 5), button: 'left', buttons: 1 });
      }
      await mouse({ type: 'mouseReleased', x: p.x + dx, y: p.y + dy, button: 'left', buttons: 0, clickCount: 1 });
    } finally {
      debuggerClient.detach();
    }
    await until(() => js(`!document.body.classList.contains('sp-dragging') && fixture.state.left === ${p.left + dx} && fixture.state.top === ${p.top + dy}`), 'trusted drag released at requested dimensions');
    const events = await js(`fixture.dragEvents.slice(${p.eventCount})`);
    assert.equal(events[0]?.type, 'start');
    assert.ok(events.some(event => event.type === 'move'));
    assert.deepEqual(events.at(-1), { type: 'finish', trusted: true, x: p.x + dx, y: p.y + dy });
    assert.ok(events.every(event => event.trusted), 'Chromium delivered trusted pointer input throughout the drag');
  }
  (async () => {
    try {
      await app.whenReady();
      const { createServer } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
      const { default: vue } = await import(pathToFileURL(path.join(root, 'node_modules/@vitejs/plugin-vue/dist/index.mjs')).href);
      server = await createServer({ root, configFile: false, cacheDir: path.join(profile, 'vite-cache'), logLevel: 'error', resolve: { alias: { '@': path.join(root, 'src') } }, optimizeDeps: { entries: [] }, plugins: [vue({ template: { compilerOptions: { isCustomElement: tag => tag === 'webview' } } }), {
        name: 'browser-layout-fixture',
        resolveId(id) { if (id === '/__browser_layout.js') return '\0browser-layout-fixture'; },
        load(id) { if (id === '\0browser-layout-fixture') return entry; },
        configureServer(vite) { vite.middlewares.use((req, res, next) => {
          if (req.url?.startsWith('/api/')) { blocked.push(req.url); res.statusCode = 501; res.end('Unexpected browser layout fixture API'); return; }
          if (req.url !== '/') return next();
          res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html><body style="margin:0"><div id="app"></div><script type="module" src="/__browser_layout.js"></script></body></html>');
        }); },
      }], server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false } });
      await server.listen(); origin = 'http://127.0.0.1:' + server.httpServer.address().port;
      win = new BrowserWindow({ width: 1200, height: 900, show: true, webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
      win.webContents.on('console-message', event => { if (event.level === 'error') { errors.push(event.message); console.error('Renderer:', event.message); } });
      await win.loadURL(origin);
      await until(() => js('!!window.fixture && !!document.querySelector("webview")'), 'real browser fixture mounted');
      const first = await inspect('fill initial');
      await drag(180, 70);
      const dragged = await inspect('fill trusted divider drag');
      assert.ok(dragged.viewport.width < first.viewport.width - 150 && dragged.viewport.height < first.viewport.height - 50, 'trusted divider changes both content dimensions');
      await resizeWindow(1000, 720);
      const resized = await inspect('fill native window resize');
      assert.ok(resized.viewport.width < dragged.viewport.width - 100 && resized.viewport.height < dragged.viewport.height - 50, JSON.stringify({ dragged, resized }));
      await js('fixture.state.inset = 24');
      const inset = await inspect('fill CSS padding and radius');
      assert.ok(inset.viewport.width < resized.viewport.width - 20);
      const retained = inset.logical;
      await js('fixture.state.collapsed = true');
      await until(() => js('fixture.placements.get("layout-guest")?.active === false'), 'collapsed placement inactive');
      await sleep(100);
      assert.deepEqual((await geometry()).logical, retained, 'collapse zero does not replace the retained logical viewport');
      await js('fixture.state.left = 260; fixture.state.collapsed = false');
      await inspect('fill unfold with new content size');
      await js('fixture.state.active = false; fixture.state.left = 310');
      await until(() => js('fixture.placements.get("layout-guest")?.active === false'), 'outer tab inactive');
      await js('fixture.state.active = true');
      await inspect('fill outer tab return');

      await clickLayout();
      const fixed = { width: 1280, height: 800 };
      await inspect('fixed initial', fixed);
      await drag(90, 30);
      await inspect('fixed divider drag', fixed);
      await resizeWindow(1100, 820);
      await inspect('fixed native window resize', fixed);
      await js('fixture.state.collapsed = true');
      await until(() => js('fixture.placements.get("layout-guest")?.active === false'), 'fixed collapse');
      assert.deepEqual((await geometry()).logical, fixed);
      await js('fixture.state.collapsed = false');
      await inspect('fixed restored', fixed);
      await clickLayout();
      await inspect('fill after fixed');

      await js('fixture.lease("persistent", 100, 1111, 777, true)');
      await until(() => js('fixture.stableCalls.some(c => c.leaseId === "persistent" && c.viewport.width === 1111 && c.viewport.height === 777)'), 'persistent lease stable');
      await drag(-70, -20);
      await inspect('fill respects persistent lease during drag', { width: 1111, height: 777 });
      await js('fixture.lease("capture", 101, 900, 650, false)');
      await until(() => js('fixture.stableCalls.some(c => c.leaseId === "capture" && c.viewport.width === 900 && c.viewport.height === 650)'), 'capture lease stable');
      await drag(40, 10);
      assert.deepEqual((await geometry()).logical, { width: 900, height: 650 }, 'temporary capture retains exact requested logical geometry');
      await js('fixture.lease("restore", 102, 1111, 777, true)');
      await until(() => js('fixture.stableCalls.some(c => c.leaseId === "restore" && c.viewport.width === 1111 && c.viewport.height === 777)'), 'restore persistent stable');
      await inspect('persistent restored', { width: 1111, height: 777 });
      await js('fixture.release()');
      await inspect('fill after lease release');

      // Independent tabs in the same product session: A is fixed, B remains fill.
      await clickLayout();
      await inspect('A fixed before B switch', fixed);
      await js('document.querySelector("#switch-layout-b").click()');
      const bFirst = await inspect('B fill first UI switch');
      await drag(-80, -25);
      await inspect('B fill divider resize');
      await js('document.querySelector("#switch-layout-guest").click()');
      await inspect('A fixed preserved on UI return', fixed);
      await js('fixture.state.inset = 16; fixture.state.left = 240');
      await inspect('A fixed changed container', fixed);
      await js('fixture.focus("layout-tab-b")');
      const bFocus = await inspect('A to B explicit tab focus');
      assert.notEqual(bFocus.logical.width, bFirst.logical.width, 'B remeasures its current container rather than keeping the previous activation size');
      await js('fixture.focus("layout-tab")');
      await inspect('A fixed preserved after B focus', fixed);
      await js('fixture.lease("A-persistent", 200, 1200, 720, true)');
      await until(() => js('fixture.stableCalls.some(c => c.leaseId === "A-persistent" && c.viewport.width === 1200 && c.viewport.height === 720)'), 'A persistent lease stable');
      await js('fixture.focus("layout-tab-b")');
      await inspect('B fill ignores other guest lease');
      assert.deepEqual(await js('JSON.parse(JSON.stringify(fixture.requests.get("layout-guest").viewport))'), { width: 1200, height: 720 }, 'B does not clear or overwrite A persistent lease');
      await js('fixture.focus("layout-tab")');
      await inspect('A persistent preserved after B', { width: 1200, height: 720 });
      await js('fixture.release(); fixture.focus("layout-tab-b")');
      await inspect('B fill after A release');
      const settled = await js('({ reports: fixture.stableCalls.length, callbacks: fixture.callbacks() })');
      await sleep(250);
      assert.deepEqual(await js('({ reports: fixture.stableCalls.length, callbacks: fixture.callbacks() })'), settled, 'steady geometry does not cause resize feedback or stable-report storms');
      assert.ok(await js('fixture.observed() > 0'), 'real ResizeObservers were attached');
      await js('fixture.unmount()');
      assert.equal(await js('fixture.observed()'), 0, 'all real ResizeObserver targets disconnected after unmount');
      assert.deepEqual(errors, []);
      assert.deepEqual(blocked, [], 'fixture never contacts a product backend or external page');
      console.log(JSON.stringify({ electron: process.versions.electron, result: 'Browser fill/fixed native geometry passed', evidence }, null, 2));
    } catch (error) { console.error(error); process.exitCode = 1; }
    finally {
      if (win && !win.isDestroyed()) win.destroy();
      await server?.close();
      app.exit(process.exitCode || 0);
    }
  })();
}
