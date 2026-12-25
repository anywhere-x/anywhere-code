// Real Electron, throwaway profile/mock keychain, and two isolated loopback origins only.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { installMainWindowGuards } = require('../dist/navigation-guard');
const { browserDiagnostic } = require('../dist/browser/diagnostic');
const profile = process.env.ANYWHERE_TEST_PROFILE;
assert.ok(profile && path.basename(profile).startsWith('anywhere-electron-e2e-'));
app.setName('anywhere-isolated-redirect');
for (const key of ['userData', 'sessionData']) app.setPath(key, profile);
app.setPath('cache', path.join(profile, 'cache'));
for (const flag of ['use-mock-keychain', 'disable-background-networking', 'disable-component-update', 'disable-gpu', 'no-proxy-server']) app.commandLine.appendSwitch(flag);
let trusted = '', foreign = '', win;
const servers = [];
let foreignRequests = 0;
app.on('window-all-closed', () => {});
app.on('session-created', current => current.webRequest.onBeforeRequest((details, done) => {
  let allowed = details.url === 'about:blank';
  try { allowed ||= [trusted, foreign].includes(new URL(details.url).origin); } catch {}
  done({ cancel: !allowed });
}));
function eventOnce(emitter, name) {
  return new Promise((resolve, reject) => {
    const callback = (...args) => { clearTimeout(timer); resolve(args); };
    const timer = setTimeout(() => { emitter.removeListener(name, callback); reject(new Error(`${name} deadline`)); }, 10000);
    emitter.once(name, callback);
  });
}
async function serve(handler) {
  const server = http.createServer(handler); servers.push(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}
async function run() {
  await app.whenReady();
  const other = await serve((_req, res) => { foreignRequests++; res.end('<script>window.foreignBridge=typeof window.anywhereDesktop</script>'); });
  foreign = `http://127.0.0.1:${other.address().port}`;
  const server = await serve((req, res) => {
    if (req.url === '/same') { res.writeHead(302, { Location: '/trusted-final' }); res.end(); }
    else if (req.url === '/cross') { res.writeHead(302, { Location: `${foreign}/foreign` }); res.end(); }
    else res.end('<title>trusted fixture</title>');
  });
  trusted = `http://127.0.0.1:${server.address().port}`;
  win = new BrowserWindow({ show: false, webPreferences: { preload: path.resolve(__dirname, '../dist/preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const wc = win.webContents;
  installMainWindowGuards(wc, { backendPort: server.address().port, loadingPagePath: path.join(profile, 'loading.html'), openExternal: () => assert.fail('redirect must not launch external browser') });
  await win.loadURL(trusted);
  assert.equal(await wc.executeJavaScript('typeof window.anywhereDesktop'), 'object');
  assert.equal(await wc.executeJavaScript('typeof window.legacyDesktop'), 'undefined');
  let finished = eventOnce(wc, 'did-finish-load');
  void wc.executeJavaScript('location.href="/same"');
  await finished;
  assert.equal(wc.getURL(), `${trusted}/trusted-final`);
  const redirected = eventOnce(wc, 'will-redirect');
  const stopped = eventOnce(wc, 'did-stop-loading');
  const expectedDiagnostic = browserDiagnostic('window-navigation-denied', `${foreign}/foreign`);
  const diagnostics = [], unexpectedWarnings = [];
  const warn = console.warn;
  // Capture only this asserted negative operation; every other warning remains visible and fails the test.
  console.warn = (...args) => {
    if (args.length === 1 && args[0] === expectedDiagnostic) diagnostics.push(args[0]);
    else { unexpectedWarnings.push(args); warn(...args); }
  };
  try {
    void wc.executeJavaScript('location.href="/cross"');
    const [event, destination, , isMainFrame] = await redirected;
    assert.equal(isMainFrame, true);
    assert.equal(destination, `${foreign}/foreign`);
    assert.equal(event.defaultPrevented, true, 'cross-origin HTTP302 must be blocked by the main-frame guard');
    await stopped;
  } finally { console.warn = warn; }
  assert.deepEqual(diagnostics, [expectedDiagnostic], 'one exact security diagnostic accompanies the blocked redirect');
  assert.deepEqual(unexpectedWarnings, []);
  console.log('PASS expected security diagnostic: window-navigation-denied; reason=cross-origin HTTP302 negative test');
  assert.equal(new URL(wc.getURL()).origin, trusted);
  assert.equal(foreignRequests, 0, 'foreign page never loads and cannot receive the preload bridge');
  assert.equal(await wc.executeJavaScript('typeof window.foreignBridge'), 'undefined');
  console.log('PASS real Electron redirects: same origin allowed; cross origin HTTP302 blocked before foreign page/bridge access');
}
run().then(() => finish(0), error => { console.error(error.stack || error); finish(1); });
async function finish(code) {
  win?.destroy();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  app.exit(code);
}
