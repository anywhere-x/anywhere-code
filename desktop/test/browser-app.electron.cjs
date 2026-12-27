const { app, BrowserWindow, session, webContents } = require('electron');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { SignJWT } = require('jose');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { BrowserGuestManager } = require('../dist/browser/guest-manager');
const { setupBrowserIpc } = require('../dist/browser/ipc');
const { installWebviewGuestHooks } = require('../dist/browser/webview-guest-security');
const { installMainWindowGuards } = require('../dist/navigation-guard');
const { startBrowserBridge } = require('../dist/browser/bridge');

const profile = process.env.ANYWHERE_TEST_PROFILE;
assert.ok(profile && path.basename(profile).startsWith('anywhere-electron-e2e-'));
app.setName('anywhere-isolated-e2e');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('cache', path.join(profile, 'cache'));
app.commandLine.appendSwitch('use-mock-keychain');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-proxy-server');

let fixtureOrigin = '';
let win;
let manager;
let bridge;
let server;
let client;
let clients = new Map();
let reloadFaviconVersion = 0;
const rejectedNetwork = [];
app.on('session-created', (current) => {
  current.webRequest.onBeforeRequest((details, callback) => {
    let allowed = details.url === 'about:blank';
    try { allowed ||= !!fixtureOrigin && new URL(details.url).origin === fixtureOrigin; } catch {}
    if (!allowed) rejectedNetwork.push(details.url.split('?')[0]);
    callback({ cancel: !allowed });
  });
});
app.on('window-all-closed', () => {});

const HOST = `<!doctype html><meta charset="utf-8"><title>Isolated desktop fixture</title><body>
<script>
const guests = new Map();
window.ensureFixtureGuest = async (sessionId) => {
  const browser = window.anywhereDesktop.browser;
  const intent = await browser.guestIntent(sessionId);
  if (guests.has(sessionId)) return { ready: true };
  const guest = document.createElement('webview');
  guest.setAttribute('partition', intent.partition);
  guest.setAttribute('src', 'about:blank');
  guest.setAttribute('allowpopups', '');
  guest.style.cssText = 'display:inline-block;width:600px;height:360px';
  const attached = new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('guest attach timeout')), 10000);
    guest.addEventListener('dom-ready', () => {
      browser.guestAttach({ ...intent, webContentsId: guest.getWebContentsId() }).then((ready) => {
        clearTimeout(deadline); resolve(ready);
      }, reject);
    });
  });
  guests.set(sessionId, guest);
  document.body.append(guest);
  return attached;
};
</script>`;
const FAVICON_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PAGE = `<!doctype html><link rel="icon" href="/favicon.png"><title>Guest fixture</title><button id="save" onclick="document.querySelector('#status').textContent='saved'">Save results</button><output id="status">before</output>`;
const EXTRA_PAGE = `<!doctype html><link rel="icon" href="/extra-favicon.png"><title>Extra guest fixture</title><button id="save">Save results</button><output id="status">before</output>`;
const reloadPage = version => `<!doctype html><link rel="icon" href="/reload-favicon.png?v=${version}"><title>Reload guest fixture</title><button id="save">Save results</button><output id="status">before</output>`;

async function run() {
  await app.whenReady();
  assert.equal(app.getPath('userData'), profile);
  assert.equal(app.getPath('sessionData'), profile);
  assert.equal(app.name, 'anywhere-isolated-e2e');
  assert.equal(app.commandLine.hasSwitch('use-mock-keychain'), true);
  server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url, 'http://fixture.invalid');
    if (['/favicon.png', '/extra-favicon.png', '/reload-favicon.png'].includes(requestUrl.pathname)) {
      res.writeHead(200, {
        'Content-Type': 'image/png', 'Content-Length': FAVICON_PNG.length, 'Cache-Control': 'no-store',
      });
      res.end(FAVICON_PNG);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (requestUrl.pathname === '/host') res.end(HOST);
    else if (requestUrl.pathname === '/extra' && requestUrl.searchParams.get('reload') === '1') res.end(reloadPage(++reloadFaviconVersion));
    else res.end(requestUrl.pathname === '/extra' ? EXTRA_PAGE : PAGE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  fixtureOrigin = `http://127.0.0.1:${port}`;
  win = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    preload: path.resolve(__dirname, '../dist/preload.js'), contextIsolation: true, nodeIntegration: false,
    sandbox: true, webviewTag: true,
  } });
  manager = new BrowserGuestManager(() => win);
  await manager.setUserScope(win.webContents, "fixture-user");
  installWebviewGuestHooks(win, manager);
  installMainWindowGuards(win.webContents, { backendPort: port, loadingPagePath: path.join(profile, 'unused-loading.html'), openExternal: () => { throw new Error('Fixture must never open external URLs'); } });
  setupBrowserIpc(manager, () => win);
  // Credential tools are not called; no vault, safeStorage, account or model is touched.
  bridge = await startBrowserBridge(manager, {}, { userDataDir: profile });
  const unauthorized = await fetch(`http://127.0.0.1:${bridge.port}/mcp`, { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  // v2 service credentials: one bound JWT per engine session, as the product backend would mint.
  const mintOwnerToken = (engineSid) => new SignJWT({
    purpose: 'browser-service', version: 2,
    binding: { owner_user_id: 'fixture-user', connection_id: 'conn-1', product_id: 'product-1', product_session_id: engineSid, engine_session_id: engineSid },
  }).setProtectedHeader({ alg: 'HS256', typ: 'anywhere-browser-service+jwt' })
    .setSubject('fixture-user').setAudience('anywhere-browser')
    .sign(new TextEncoder().encode(bridge.token));
  const clientFor = async (sid) => {
    if (!clients.has(sid)) {
      const client = new Client({ name: 'isolated-engine-fixture', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${bridge.port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${await mintOwnerToken(sid)}` } },
      }));
      clients.set(sid, client);
    }
    return clients.get(sid);
  };
  client = await clientFor('fixture-one');
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), ['use']);
  assert.deepEqual(Object.keys(tools.tools[0].inputSchema.properties).sort(), ['code', 'timeout_ms', 'title']);
  assert.equal(tools.tools[0].inputSchema.additionalProperties, false);
  await win.loadURL(fixtureOrigin + '/host');
  await win.webContents.executeJavaScript('window.anywhereDesktop.browser.guestUserScope("fixture-user")');
  await win.webContents.executeJavaScript(`window.__guestStateEvents = []; window.anywhereDesktop.browser.onBrowserEvent(event => { if (event && event.type === 'state') window.__guestStateEvents.push(event); });`);
  assert.equal(await win.webContents.executeJavaScript('typeof window.anywhereDesktop.browser.guestIntent'), 'function');
  for (const sid of ['fixture-one', 'fixture-two']) {
    const ready = await win.webContents.executeJavaScript(`window.ensureFixtureGuest(${JSON.stringify(sid)})`);
    assert.equal(ready.ready, true);
  }
  assert.equal(win.isVisible(), false);
  const snapshot = await win.webContents.executeJavaScript('window.anywhereDesktop.browser.guestSnapshot()');
  assert.equal(snapshot.intents.length, 2);
  const bootstrap = "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab');\n";
  const selected = "const tab = await browser.tabs.selected(); if (!tab) throw new Error('Missing selected tab');\n";
  const request = async (code, sid, metadata = { session_id: sid, agent_id: 'fixture-agent', call_id: 'fixture-call' }) => {
    const sessionClient = await clientFor(sid);
    return sessionClient.callTool({ name: 'use', arguments: { code: bootstrap + code, title: '验证真实浏览器页面' }, _meta: metadata });
  };
  const call = async (code, sid) => {
    const result = await request(code, sid);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return result;
  };
  const textOf = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  const observeTabs = sid => call('nodeRepl.write(JSON.stringify(await browser.tabs.list()));', sid);
  const observeGuestSnapshot = () => win.webContents.executeJavaScript('window.anywhereDesktop.browser.guestSnapshot()');
  const obsolete = await request(selected + `await tab.goto(${JSON.stringify(fixtureOrigin + '/guest')});`, 'fixture-one', { obsolete: { session_id: 'fixture-one' } });
  assert.equal(obsolete.isError, true);
  for (const sid of ['fixture-one', 'fixture-two']) {
    await observeTabs(sid);
    await call(selected + `await tab.goto(${JSON.stringify(fixtureOrigin + '/guest')}); await tab.playwright.waitForLoadState({ state: 'domcontentloaded' });`, sid);
    const guestId = manager.listTabs(sid).find(tab => tab.guestId === sid).guestId;
    for (let attempt = 0; attempt < 100 && manager.state(guestId)?.favicon !== fixtureOrigin + '/favicon.png'; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(manager.state(guestId)?.favicon, fixtureOrigin + '/favicon.png');
    const snapshotState = (await observeGuestSnapshot()).states.find(state => state.sessionId === sid);
    assert.equal(snapshotState?.favicon, fixtureOrigin + '/favicon.png');
  }
  await observeTabs('fixture-one');
  const pageSnapshot = await call(selected + 'nodeRepl.write(await tab.playwright.domSnapshot());', 'fixture-one');
  const text = textOf(pageSnapshot);
  assert.match(text, /Save results/);
  const ref = /\[(e\d+)\] button#save\b/.exec(text)?.[1];
  assert.ok(ref, text);
  await call(selected + "await tab.playwright.getByRole('button', { name: 'Save results', exact: true }).click(); nodeRepl.write(await tab.playwright.domSnapshot());", 'fixture-one');
  const status = async sid => textOf(await call(selected + "nodeRepl.write(await tab.playwright.evaluate(() => document.querySelector('#status').textContent));", sid));
  assert.equal(await status('fixture-one'), 'saved');
  const guestBridge = await call(selected + 'nodeRepl.write(await tab.playwright.evaluate(() => typeof window.anywhereDesktop));', 'fixture-one');
  assert.equal(textOf(guestBridge), 'undefined');
  assert.equal(await status('fixture-two'), 'before');
  await observeTabs('fixture-one');
  const extra = JSON.parse(textOf(await call(`const tab = await browser.tabs.new(${JSON.stringify(fixtureOrigin + '/extra')}); nodeRepl.write(JSON.stringify({ id: tab.id }));`, 'fixture-one')));
  const extraGuestId = manager.resolveTab('fixture-one', extra.id);
  assert.notEqual(extraGuestId, 'fixture-one');
  await win.webContents.executeJavaScript(`window.ensureFixtureGuest(${JSON.stringify(extraGuestId)})`);
  for (let attempt = 0; attempt < 100 && manager.state(extraGuestId)?.url !== fixtureOrigin + '/extra'; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  for (let attempt = 0; attempt < 100 && manager.state(extraGuestId)?.favicon !== fixtureOrigin + '/extra-favicon.png'; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(manager.state(extraGuestId)?.favicon, fixtureOrigin + '/extra-favicon.png');
  await observeTabs('fixture-one');
  const extraSnapshotState = (await observeGuestSnapshot()).states.find(state => state.sessionId === extraGuestId);
  assert.equal(extraSnapshotState?.favicon, fixtureOrigin + '/extra-favicon.png');
  await call(`const tab = await browser.tabs.get(${JSON.stringify(extra.id)}); await tab.goto(${JSON.stringify(fixtureOrigin + '/extra?reload=1')});`, 'fixture-one');
  for (let attempt = 0; attempt < 100 && !manager.state(extraGuestId)?.favicon?.startsWith(fixtureOrigin + '/reload-favicon.png?v='); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  const firstReloadFavicon = manager.state(extraGuestId)?.favicon;
  assert.ok(firstReloadFavicon?.startsWith(fixtureOrigin + '/reload-favicon.png?v='));
  const beforeReloadEventCount = await win.webContents.executeJavaScript('window.__guestStateEvents.length');
  await call(`const tab = await browser.tabs.get(${JSON.stringify(extra.id)}); await tab.reload();`, 'fixture-one');
  for (let attempt = 0; attempt < 100 && (manager.state(extraGuestId)?.loading === true || manager.state(extraGuestId)?.favicon === firstReloadFavicon); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  const reloadEvents = await win.webContents.executeJavaScript(`window.__guestStateEvents.slice(${beforeReloadEventCount}).filter(event => event.sessionId === ${JSON.stringify(extraGuestId)}).map(event => ({ url: event.state.url, favicon: event.state.favicon }))`);
  const sawReloadDefault = reloadEvents.some(event => event.favicon === null);
  assert.equal(sawReloadDefault, true, 'reload publishes a default favicon state before the committed page event');
  assert.ok(manager.state(extraGuestId)?.favicon?.startsWith(fixtureOrigin + '/reload-favicon.png?v='), JSON.stringify({ state: manager.state(extraGuestId), reloadEvents }));
  assert.notEqual(manager.state(extraGuestId)?.favicon, firstReloadFavicon, 'reload receives the newly observed favicon URL');
  const extraSnapshot = await call(`const tab = await browser.tabs.get(${JSON.stringify(extra.id)}); nodeRepl.write(await tab.playwright.domSnapshot());`, 'fixture-one');
  assert.match(textOf(extraSnapshot), /\/extra/);
  const shot = await call(`const tab = await browser.tabs.get(${JSON.stringify(extra.id)}); nodeRepl.emitImage(await tab.screenshot());`, 'fixture-one');
  assert.ok(shot.content.some(item => item.type === 'image' && item.data.length > 100));
  assert.equal(manager.selectedTabId('fixture-one'), extra.id);
  assert.match(textOf(await call(selected + 'nodeRepl.write(await tab.playwright.domSnapshot());', 'fixture-one')), /\/extra/);
  assert.equal(await status('fixture-two'), 'before');
  const foreign = await request(`const tab = await browser.tabs.get(${JSON.stringify(extra.id)}); await tab.playwright.domSnapshot();`, 'fixture-two');
  assert.equal(foreign.isError, true);
  assert.match(JSON.stringify(foreign.content), /Unknown browser tab|不属于/);
  const beforePopupIds = new Set(manager.listTabs('fixture-one').map(tab => tab.tabId));
  const primaryTabId = manager.listTabs('fixture-one').find(tab => tab.guestId === 'fixture-one').tabId;
  await observeTabs('fixture-one');
  await call(`const tab = await browser.tabs.get(${JSON.stringify(primaryTabId)}); nodeRepl.write(await tab.playwright.evaluate(url => { window.open(url); return 'opened'; }, ${JSON.stringify(fixtureOrigin + '/popup')}));`, 'fixture-one');
  for (let attempt = 0; attempt < 100 && manager.listTabs('fixture-one').length === beforePopupIds.size; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  const createdPopups = manager.listTabs('fixture-one').filter(tab => !beforePopupIds.has(tab.tabId));
  assert.equal(createdPopups.length, 1, 'window.open creates exactly one owned logical page');
  const popupGuestId = manager.resolveTab('fixture-one', createdPopups[0].tabId);
  // This fixture deliberately mounts guests itself. A pending page has no observed URL
  // until its physical guest is attached; do not use a requested URL as an attach receipt.
  await win.webContents.executeJavaScript(`window.ensureFixtureGuest(${JSON.stringify(popupGuestId)})`);
  for (let attempt = 0; attempt < 100 && manager.state(popupGuestId)?.url !== fixtureOrigin + '/popup'; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  const popupList = JSON.parse(textOf(await observeTabs('fixture-one')));
  const popupInfo = popupList.find(tab => tab.id === createdPopups[0].tabId);
  assert.equal(popupInfo?.url, fixtureOrigin + '/popup', JSON.stringify(popupList));
  assert.equal(manager.state('fixture-one').url, fixtureOrigin + '/guest');
  assert.equal(manager.selectedTabId('fixture-one'), primaryTabId, 'popup does not change the explicitly selected source tab');
  assert.match(textOf(await call(`const tab = await browser.tabs.get(${JSON.stringify(popupInfo.id)}); nodeRepl.write(await tab.playwright.domSnapshot());`, 'fixture-one')), /\/popup/);
  await call(`await browser.tabs.finalize({ keep: [{ tab: ${JSON.stringify(popupInfo.id)}, status: 'handoff' }] });`, 'fixture-one');
  assert.equal(manager.listTabs('fixture-one').find(tab => tab.tabId === popupInfo.id).status, 'handoff');
  assert.equal(manager.listTabs('fixture-one').length, 3, 'finalize never closes omitted pages');
  await call(`await (await browser.tabs.get(${JSON.stringify(extra.id)})).close();`, 'fixture-one');
  const closed = await request(`await browser.tabs.get(${JSON.stringify(extra.id)});`, 'fixture-one');
  assert.equal(closed.isError, true);
  assert.equal(manager.listTabs('fixture-one').length, 2);
  assert.equal(await status('fixture-two'), 'before');
  assert.equal(fs.existsSync(path.join(profile, 'browser-credentials.json')), false);
  assert.equal(win.isVisible(), false, 'navigation, snapshot, click and session isolation must not show the hidden host');
  return { result: 'PASS', runtime: `Electron ${process.versions.electron}`, chromium: process.versions.chrome, assertions: ['production preload bridge', 'real webview GuestManager attach', 'Bearer auth', 'MCP tools/list', 'current flat identity', 'obsolete nested identity rejected', 'actual guest navigate/snapshot/click', 'session isolation', 'no privileged bridge in guest', 'hidden-host navigation/snapshot/click/session isolation', 'all MCP clients closed', 'native guests destroyed before success'], externalRequestsBlocked: rejectedNetwork.length };
}
run().then(async (report) => {
  for (const c of clients.values()) await c.close();
  clients.clear();
  await manager.destroyAll();
  const guests = webContents.getAllWebContents().filter(wc => wc.getType() === 'webview');
  const destroyed = guests.map(guest => once(guest, 'destroyed'));
  const closed = once(win, 'closed');
  win.close();
  await Promise.all([...destroyed, closed]);
  assert.ok(guests.every(guest => guest.isDestroyed()), 'all native guests are destroyed before the fixture reports success');
  bridge.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify(report));
  app.quit();
}).catch(async (error) => {
  console.error(error.stack || String(error));
  try { await client?.close(); await manager?.destroyAll(); } catch {}
  win?.destroy(); bridge?.close(); server?.close();
  app.exit(1);
});
