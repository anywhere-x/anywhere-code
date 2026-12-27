// Actual Vue Host + production preload/IPC/Main manager. Only loopback fixture pages and Vite code are reachable.
const { app, BrowserWindow, ipcMain } = require('electron');
const { initializeWebStorage, createWebStorage, setupWebStorageIpc } = require('../dist/web-storage');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter, once } = require('node:events');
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
const source = process.env.BROWSER_SCOPE_SOURCE_URL;
assert.ok(source && new URL(source).hostname === '127.0.0.1');
app.setName('anywhere-isolated-account-scope');
for (const key of ['userData','sessionData']) app.setPath(key, profile);
app.setPath('cache', path.join(profile,'cache'));
for (const flag of ['use-mock-keychain','disable-background-networking','disable-component-update','disable-gpu','no-proxy-server']) app.commandLine.appendSwitch(flag);
let origin = '', win, server, bridge, client;
const events = new EventEmitter();
const external = [];
app.on('window-all-closed', () => {});
app.on('session-created', ses => ses.webRequest.onBeforeRequest((details, done) => {
  let allowed = details.url === 'about:blank';
  try { allowed ||= [source, origin, source.replace(/^http:/, "ws:")].includes(new URL(details.url).origin); } catch {}
  if (!allowed) external.push('blocked');
  done({cancel: !allowed});
}));
function nextEvent(predicate) {
  return new Promise((resolve, reject) => {
    const handler = event => { if (predicate(event)) { clearTimeout(timer); events.removeListener('event',handler); resolve(event); } };
    const timer = setTimeout(() => { events.removeListener('event',handler); reject(new Error('guest state deadline')); }, 15000);
    events.on('event',handler);
  });
}
async function token(userId) {
  return new SignJWT({
    purpose: 'browser-service', version: 2,
    binding: { owner_user_id: userId, connection_id: 'scope-engine', product_id: 'scope-product', product_session_id: 'same-session', engine_session_id: 'same-session' },
  }).setProtectedHeader({alg:'HS256',typ:'anywhere-browser-service+jwt'}).setSubject(userId).setAudience('anywhere-browser').sign(new TextEncoder().encode(bridge.token));
}
async function run() {
  await app.whenReady();
  setupWebStorageIpc(ipcMain, createWebStorage(initializeWebStorage(profile)));
  server = http.createServer((req,res) => {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    res.end(req.url === '/host' ? '<div id="host"></div>' : `<title>${req.url === '/A' ? 'A-private-page' : 'B-page'}</title><button>fixture</button>`);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  win = new BrowserWindow({show:false,width:1000,height:700,webPreferences:{preload:path.resolve(__dirname,'../dist/preload.js'),contextIsolation:true,nodeIntegration:false,sandbox:true,webviewTag:true}});
  const manager = new BrowserGuestManager(() => win, { emit: event => { events.emit('event',event); win.webContents.send('anywhere:browser:event',event); } });
  setupBrowserIpc(manager,() => win); installWebviewGuestHooks(win,manager);
  installMainWindowGuards(win.webContents,{backendPort:server.address().port,loadingPagePath:path.join(profile,'loading.html'),openExternal:()=>assert.fail('no external browser')});
  bridge = await startBrowserBridge(manager,{},{userDataDir:profile});
  const firstPaint = once(win, 'ready-to-show');
  await win.loadURL(origin+'/host');
  await firstPaint;
  win.showInactive();
  await win.webContents.executeJavaScript(`(async()=>{
    const {createApp,nextTick}=await import(${JSON.stringify(source+'/node_modules/.vite/deps/vue.js')});
    const {default:Host}=await import(${JSON.stringify(source+'/src/components/workspace/BrowserGuestSurfaceHost.vue')});
    const scope=await import(${JSON.stringify(source+'/src/utils/userScope.ts')});
    const browser=await import(${JSON.stringify(source+'/src/composables/useEmbeddedBrowser.ts')});
    const app=createApp(Host); app.config.compilerOptions.isCustomElement=tag=>tag==='webview'; app.mount('#host');
    window.fixture={scope,browser,nextTick,app};
  })()`);
  const readyA = nextEvent(event => event.type==='state' && event.state.url===origin+'/A' && !event.state.loading);
  await win.webContents.executeJavaScript(`(async()=>{fixture.scope.adoptUserScope('A'); await fixture.browser.useEmbeddedBrowser().start('same-session',${JSON.stringify(origin+'/A')});})()`);
  await readyA;
  const oldIntent = manager.snapshot().intents[0], oldGuest = win.webContents;
  const oldScope = manager.scope();
  const { webContents } = require('electron');
  const childA = webContents.getAllWebContents().find(wc=>wc.getType()==='webview' && wc.getURL()===origin+'/A');
  assert.ok(childA);
  await childA.executeJavaScript('document.cookie="owner_fixture=A; path=/";localStorage.setItem("owner_fixture","A")');
  // Exercise the public multi-tab API through the actual reactive composable, preload,
  // IPC and root GuestSurfaceHost, without a foreground panel or Playwright.
  const extraReady = nextEvent(event => event.type==='state' && event.state.url===origin+'/A-extra' && !event.state.loading);
  const extra = await win.webContents.executeJavaScript(`fixture.browser.createBrowserTab('same-session',${JSON.stringify(origin+'/A-extra')})`);
  await extraReady;
  assert.notEqual(extra.guestId,'same-session');
  assert.deepEqual(await win.webContents.executeJavaScript(`fixture.browser.browserTabsForSession('same-session').map(tab=>tab.guestId).sort()`), ['same-session',extra.guestId].sort());
  assert.equal(await win.webContents.executeJavaScript(`fixture.browser.browserTabsForSession('foreign-session').length`),0);
  assert.equal(await childA.executeJavaScript('localStorage.getItem("owner_fixture")'),'A');
  const extraGuest = webContents.getAllWebContents().find(wc=>wc.getType()==='webview' && wc.getURL()===origin+'/A-extra');
  assert.ok(extraGuest);
  assert.equal(await extraGuest.executeJavaScript('document.cookie'),'');
  assert.equal(await extraGuest.executeJavaScript('localStorage.getItem("owner_fixture")'),null);
  assert.equal(await win.webContents.executeJavaScript(`fixture.browser.closeBrowserTab('same-session',${JSON.stringify(extra.tabId)})`),true);
  await win.webContents.executeJavaScript('fixture.nextTick()');
  assert.equal(extraGuest.isDestroyed(),true);
  assert.equal(childA.isDestroyed(),false);
  assert.equal(await win.webContents.executeJavaScript(`fixture.browser.browserTabsForSession('same-session').length`),1);
  await win.webContents.executeJavaScript('(async()=>{fixture.scope.clearUserScope();await fixture.browser.refreshBrowserSnapshot();await fixture.nextTick();})()');
  assert.equal(manager.scope().userId,null);
  assert.equal(manager.snapshot().intents.length,0);
  assert.equal(childA.isDestroyed(),true);
  assert.equal(await oldGuest.executeJavaScript('document.querySelectorAll("webview").length'),0);
  const readyB = nextEvent(event => event.type==='state' && event.state.url===origin+'/B' && !event.state.loading);
  await win.webContents.executeJavaScript(`(async()=>{fixture.scope.adoptUserScope('B');await fixture.browser.useEmbeddedBrowser().start('same-session',${JSON.stringify(origin+'/B')});})()`);
  await readyB;
  const next = manager.snapshot().intents[0];
  const childB = webContents.getAllWebContents().find(wc=>wc.getType()==='webview' && wc.getURL()===origin+'/B');
  assert.ok(childB);
  assert.equal(await childB.executeJavaScript('document.cookie'), '');
  assert.equal(await childB.executeJavaScript('localStorage.getItem("owner_fixture")'), null);
  assert.notEqual(next.scopeId,oldScope.scopeId); assert.ok(next.generation>oldIntent.generation); assert.notEqual(next.partition,oldIntent.partition);
  oldGuest.send('anywhere:browser:event',{scopeId:oldScope.scopeId,type:'guest-intent',sessionId:'old-A',intent:{...oldIntent,sessionId:'old-A'}});
  oldGuest.send('anywhere:browser:event',{scopeId:oldScope.scopeId,type:'state',sessionId:'same-session',state:{sessionId:'same-session',generation:oldIntent.generation,title:'A-private-page',url:origin+'/A'}});
  const bootstrap = "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab');\n";
  const navigateA = bootstrap + `const tab = await browser.tabs.selected() ?? await browser.tabs.new(); await tab.goto(${JSON.stringify(origin+'/A')});`;
  const oldRequest = await fetch(`http://127.0.0.1:${bridge.port}/mcp`,{method:'POST',headers:{Authorization:`Bearer ${await token('A')}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'use',arguments:{code:navigateA,title:'验证账号页面隔离'},_meta: {session_id:'same-session'}}})});
  assert.equal(oldRequest.status,400,'a valid A credential with matching session metadata must fail the current B account scope');
  assert.deepEqual(await oldRequest.json(),{error:'浏览器调用账号已失效'});
  assert.equal(manager.snapshot().intents.length,1);
  assert.equal(await oldGuest.executeJavaScript('fixture.browser.browserGuestIntents.has("old-A")'),false);
  assert.equal(await oldGuest.executeJavaScript('fixture.browser.browserGuestStates.get("same-session").url'),origin+'/B');
  client = new Client({name:'B-fixture',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${bridge.port}/mcp`),{requestInit:{headers:{Authorization:`Bearer ${await token('B')}`}}}));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool=>tool.name),['use']);
  const unknownSession = await client.callTool({name:'use',arguments:{code:navigateA,title:'验证绑定会话围栏'},_meta: {session_id:'never-created-B'}});
  assert.equal(unknownSession.isError,true,'the current B account cannot choose an unknown session outside its signed binding');
  assert.match(JSON.stringify(unknownSession.content),/浏览器调用方与已绑定会话不匹配/);
  assert.equal(manager.snapshot().intents.length,1);
  assert.equal(childB.getURL(),origin+'/B');
  const listed = await client.callTool({name:'use',arguments:{code:bootstrap+'nodeRepl.write(JSON.stringify(await browser.tabs.list()));',title:'查看当前账号页面'},_meta:{session_id:'same-session'}});
  assert.equal(listed.isError,undefined,JSON.stringify(listed));
  const tabs = JSON.parse(listed.content[0].text);
  const current = tabs.find(tab=>tab.url===origin+'/B');
  assert.ok(current,JSON.stringify(tabs));
  const snapshot = await client.callTool({name:'use',arguments:{code:bootstrap+`const tab = await browser.tabs.get(${JSON.stringify(current.id)}); nodeRepl.write(await tab.playwright.domSnapshot());`,title:'读取当前账号页面'},_meta: {session_id:'same-session'}});
  assert.equal(snapshot.isError,undefined); assert.match(JSON.stringify(snapshot.content),/B-page/); assert.doesNotMatch(JSON.stringify(snapshot.content),/A-private-page/);
  assert.deepEqual(external,[]);
  console.log('PASS actual Vue BrowserGuestSurfaceHost + Main: A logout destroys guest; B gets new partition/scope/generation; late A events and signed unknown-sid tool call rejected; B signed tool call works');
  await manager.setUserScope(win.webContents,null);
  // 新Main实例即使generation从1开始，同sid也产生全新非持久分区，不能取到旧账号cookie。
  const restarted = new BrowserGuestManager(() => win);
  await restarted.setUserScope(win.webContents, 'A');
  const fresh = restarted.createIntent(win.webContents, 'same-session');
  assert.notEqual(fresh.partition, oldIntent.partition);
  const { session } = require('electron');
  assert.equal(session.fromPartition(fresh.partition).isPersistent(), false);
  assert.deepEqual(await session.fromPartition(fresh.partition).cookies.get({url:origin}), []);
  await restarted.setUserScope(win.webContents,null);
  // End the renderer lifecycle while its Main sender still exists; a destroyed host cannot ACK late stability IPC.
  await win.webContents.executeJavaScript('(async()=>{fixture.scope.clearUserScope();fixture.app.unmount();await fixture.nextTick();await fixture.browser.refreshBrowserSnapshot();})()');
  assert.equal(await win.webContents.executeJavaScript('document.querySelectorAll("webview").length'),0);
  console.log('PASS scope fixture cleanup: renderer unmounted and scope IPC drained before host destruction');
}
run().then(()=>finish(0),error=>{console.error(error.stack||error);finish(1)});
async function finish(code) { await client?.close(); bridge?.close(); win?.destroy(); if(server)await new Promise(resolve=>server.close(resolve));app.exit(code); }
