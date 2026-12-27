// Real Electron, throwaway profile/mock keychain, and two isolated loopback origins only.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { installMainWindowGuards } = require('../dist/navigation-guard');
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
  // The page path and query of a blocked destination are private: a diagnostic may name the site, never the page.
  const blockedTarget = `${foreign}/private-page?token=DIAGNOSTIC_PRIVATE_PATH#secret`;
  const server = await serve((req, res) => {
    if (req.url === '/same') { res.writeHead(302, { Location: '/trusted-final' }); res.end(); }
    else if (req.url === '/cross') { res.writeHead(302, { Location: blockedTarget }); res.end(); }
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
  // Every warning is passed through unchanged; only the ones about the blocked navigation are inspected.
  const diagnostics = [];
  const warn = console.warn;
  console.warn = (...args) => { diagnostics.push(args.map(String).join(' ')); warn(...args); };
  try {
    void wc.executeJavaScript('location.href="/cross"');
    const [event, destination, , isMainFrame] = await redirected;
    assert.equal(isMainFrame, true);
    assert.equal(destination, blockedTarget);
    assert.equal(event.defaultPrevented, true, 'cross-origin HTTP302 must be blocked by the main-frame guard');
    await stopped;
  } finally { console.warn = warn; }
  // A blocked navigation is reported, so the operator can see which site was refused …
  const aboutTheBlock = diagnostics.filter(line => line.includes(foreign));
  assert.ok(aboutTheBlock.length >= 1, `the blocked redirect is reported: ${JSON.stringify(diagnostics)}`);
  // … and the report names the site only: the page path, query and fragment stay out of the log.
  for (const line of aboutTheBlock) {
    assert.equal(/private-page|DIAGNOSTIC_PRIVATE_PATH|secret/.test(line), false, `a diagnostic must not carry the page path of a blocked destination: ${line}`);
  }
  console.log('PASS blocked cross-origin redirect is reported by site, without the page path; reason=cross-origin HTTP302 negative test');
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
