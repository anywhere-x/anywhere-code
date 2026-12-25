// Run after the parent has built frontend/dist and desktop/dist; this test never builds:
// node desktop/test/run-browser-app.cjs workbench-layout.electron.cjs
// No Playwright, product main process, real backend, engine, or user profile is used.
if (process.argv.includes('--workbench-fixture-server')) {
  // Test-only extension of the existing all-API fixture: every file, device,
  // workspace and byte below is synthetic. No path is read from disk and no
  // request is forwarded to a product backend or an engine.
  const http = require('node:http');
  const { pathToFileURL } = require('node:url');
  const path = require('node:path');
  const createServer = http.createServer;
  const extensionRequests = [];
  const workspaces = [
    { id: 'fixture-work-a', name: '夹具位置 A', device_id: 'fixture-device-a', path: '/fixture-a/workspace-a' },
    { id: 'fixture-work-b', name: '夹具位置 B', device_id: 'fixture-device-b', path: '/fixture-b/workspace-b' },
  ];
  const devices = workspaces.map((workspace, index) => ({ id: workspace.device_id, device_id: workspace.device_id,
    name: `夹具设备 ${index === 0 ? 'A' : 'B'}`, type: 'http', enabled: true, managed_by: 'deployment',
    base_url: 'https://device.fixture.invalid', config: { root_path: `/fixture-${index === 0 ? 'a' : 'b'}` },
    headers_configured: false, sandbox_enabled: false, created_at: '', updated_at: '' }));
  const entries = [{ name: 'alpha.txt', type: 'file', size: 30 }, { name: 'beta.txt', type: 'file', size: 30 }, { name: 'folder', type: 'directory' }];
  const json = (res, value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
  async function bodyOf(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  function sessionWorkspaces(value) {
    if (Array.isArray(value)) return value.map(sessionWorkspaces);
    if (!value || typeof value !== 'object') return value;
    if (value.connection_id === 'builtin' && value.binding_state === 'bound') return { ...value, project_id: 'fixture-project', workspaces, active_workspace_id: workspaces[0].id };
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sessionWorkspaces(item)]));
  }
  http.createServer = function (...args) {
    const listener = args.pop();
    return createServer.call(this, ...args, async (req, res) => {
      try {
        const url = new URL(req.url, 'http://fixture.invalid'), pathname = url.pathname;
        if (req.method === 'GET' && pathname === '/native-browser-a') {
          extensionRequests.push({ path: pathname, method: req.method, query: Object.fromEntries(url.searchParams), body: {} });
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" });
          res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Workbench browser fixture A</title></head><body><h1 id="owned-guest-content">Owned guest restore content A</h1></body></html>');
          return;
        }
        const resourceList = req.method === 'GET' && ['/api/subagents', '/api/rules'].includes(pathname);
        const agentList = req.method === 'POST' && pathname === '/api/agents/list';
        const fixtureRead = ['/api/devices', '/api/devices/status', '/api/projects', '/api/git/status', '/__workbench-fixture'].includes(pathname);
        const fileGet = req.method === 'GET' && pathname === '/api/files/get';
        const fileRead = fileGet || (req.method === 'POST' && ['/api/files/list', '/api/files/batch-list', '/api/files/browser-roots', '/api/files/stat', '/api/files/read'].includes(pathname));
        if (resourceList || agentList || fixtureRead || fileRead) {
          const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await bodyOf(req) : {};
          extensionRequests.push({ path: pathname, method: req.method, body, query: Object.fromEntries(url.searchParams) });
          if (pathname === '/__workbench-fixture') return json(res, { extensionRequests });
          if (pathname === '/api/devices') return json(res, { items: devices, default_device_id: devices[0].device_id });
          if (pathname === '/api/devices/status') return json(res, { engine_reachable: true, devices: devices.map(device => ({ device_id: device.device_id, type: 'http', online: true, root_path: device.config.root_path, capabilities: { home: device.config.root_path } })) });
          if (pathname === '/api/projects') return json(res, { items: [{ id: 'fixture-project', owner_user_id: 'engine-browser-fixture', title: '夹具项目', workspaces, created_at: '', updated_at: '' }], total: 1 });
          if (pathname === '/api/git/status') return json(res, { device_id: url.searchParams.get('device_id'), path: url.searchParams.get('path'), state: 'not_repo', repo_root: '', branch: '', commit: '', detached: false, upstream: '', ahead: 0, behind: 0, changed: null, reason: '' });
          if (fileRead) {
            const deviceId = body.deviceId || body.location?.deviceId || (fileGet ? url.searchParams.get('deviceId') : undefined);
            const device = devices.find(item => item.device_id === deviceId);
            if (!device) return json(res, { error: { code: 'DEVICE_NOT_FOUND', message: 'Unknown synthetic fixture device' } }, 404);
            if (pathname === '/api/files/list') return json(res, { deviceId, path: body.path, entries });
            if (pathname === '/api/files/batch-list') return json(res, { results: (body.paths || []).map(directory => ({ path: directory, entries })) });
            if (pathname === '/api/files/browser-roots') return json(res, { deviceId, os: 'linux', home: device.config.root_path, user_home: device.config.root_path, roots: [{ name: '夹具根目录', path: device.config.root_path }], locations: [{ id: 'home', name: '夹具根目录', path: device.config.root_path }] });
            const location = fileGet ? { deviceId, path: url.searchParams.get('path') } : body.location;
            if (!location || (location.path !== device.config.root_path && !location.path?.startsWith(device.config.root_path + '/'))) return json(res, { error: { code: 'NOT_FOUND', message: 'Outside the synthetic fixture namespace' } }, 404);
            const isFile = /[.]txt$/.test(location.path);
            const content = `${deviceId}:${location.path.split('/').pop()} fixture content`;
            if (pathname === '/api/files/stat') return json(res, { location, path: location.path, type: isFile ? 'file' : 'directory', size: isFile ? Buffer.byteLength(content) : 0, mtime: 1 });
            if (!isFile) return json(res, { error: { code: 'IS_A_DIRECTORY', message: 'Synthetic fixture directory' } }, 400);
            const bytes = Buffer.from(content, 'utf8');
            const offset = fileGet ? Number(url.searchParams.get('offset') || 0) : 0;
            const length = fileGet && url.searchParams.has('length') ? Number(url.searchParams.get('length')) : bytes.length;
            if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) return json(res, { error: { code: 'INVALID_ARGUMENT', message: 'Invalid synthetic byte range' } }, 400);
            const result = bytes.subarray(offset, offset + length);
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': result.length, 'Cache-Control': 'no-store' }); res.end(result); return;
          }
          return json(res, { items: [], total: 0 });
        }
        // Preserve the shared catalog/timeline protocol. A real persisted answer
        // makes ChatView mount production MarkdownRenderer with its sessionId and
        // actual provided session bus, rather than a test-created event emitter.
        const markdownTimeline = req.method === 'POST' && pathname === '/api/sessions/timeline/read';
        if ((req.method === 'GET' && pathname.startsWith('/api/sessions')) || markdownTimeline) {
          const end = res.end;
          res.end = function (chunk, ...rest) {
            if (chunk) {
              const value = JSON.parse(String(chunk));
              if (markdownTimeline && res.statusCode === 200 && value.snapshot) {
                const runId = 'workbench-markdown-run';
                const entry = (key, kind, fields, seq) => ({
                  ...fields, item_id: key, kind, seq, idx: 0, rev: seq, run_id: runId, agent_id: value.snapshot.agent_id,
                });
                const url = `http://${req.headers.host}/native-browser-a`;
                const run = entry(runId, 'run', { outcome: 'completed', started_at: 1, ended_at: 3 }, 1);
                const answer = entry('workbench-markdown-answer', 'assistant_message', {
                  text: `[Markdown 从收起打开网页](${url}) · [Markdown 在多页中打开网页](${url})`,
                }, 2);
                chunk = JSON.stringify({ ...value, items: [run, answer] });
              } else chunk = JSON.stringify(sessionWorkspaces(value));
            }
            return end.call(this, chunk, ...rest);
          };
        }
        return listener(req, res);
      } catch (error) { if (!res.headersSent) json(res, { error: { code: 'WORKBENCH_FIXTURE_ERROR', message: error.message } }, 500); else res.end(); }
    });
  };
  import(pathToFileURL(path.resolve(__dirname, '../../frontend/tests/engineConnections.fixture-server.mjs')).href)
    .catch(error => { console.error(error); process.exitCode = 1; });
} else if (process.type === 'renderer') {
  // Test-only shell/storage preload. Browser calls use the actual production
  // IPC + Main guest manager; their pages are about:blank in memory partitions.
  // No product desktop main, PTY, vault or native notification is started.
  const { contextBridge, ipcRenderer } = require('electron');
  let browserScopeId = null;
  const browserInvoke = (channel, ...args) => ipcRenderer.invoke(channel, browserScopeId, ...args);
  localStorage.setItem('app.locale', 'zh-CN');
  if (!localStorage.getItem('anywhere.theme')) localStorage.setItem('anywhere.theme', 'light');
  contextBridge.exposeInMainWorld('anywhereDesktop', {
    platform: 'darwin', getFullscreen: async () => false,
    onFullscreenChanged() {}, onNotifyClicked() {}, notify() {},
    setNativeTheme() {}, setTitleBarOverlayColors() {}, toggleMaximize() {},
    storageGet: key => localStorage.getItem(key),
    storageRead: key => ({ status: 'read', value: localStorage.getItem(key) }),
    storageSet(key, value) { localStorage.setItem(key, value); return { status: 'persisted' }; },
    storageRemove(key) { localStorage.removeItem(key); return { status: 'persisted' }; },
    browser: {
      async guestUserScope(userId) { const scope = await ipcRenderer.invoke('anywhere:browser-guest:user-scope', userId); browserScopeId = scope.scopeId; return scope; },
      guestSnapshot: () => browserInvoke('anywhere:browser-guest:snapshot'),
      tabNew: (sessionId, url) => browserInvoke('anywhere:browser-tab:new', sessionId, url),
      tabClose: (sessionId, tabId) => browserInvoke('anywhere:browser-tab:close', sessionId, tabId),
      guestIntent: sessionId => browserInvoke('anywhere:browser-guest:intent', sessionId),
      guestAttach: input => browserInvoke('anywhere:browser-guest:attach', input),
      guestDetach: (sessionId, generation) => browserInvoke('anywhere:browser-guest:detach', sessionId, generation),
      guestNavigate: (sessionId, generation, url) => browserInvoke('anywhere:browser-guest:navigate', sessionId, generation, url),
      guestControl: (sessionId, generation, action) => browserInvoke('anywhere:browser-guest:control', sessionId, generation, action),
      guestSurfaceStable: input => browserInvoke('anywhere:browser-guest:surface-stable', input),
      guestPanelActive: (sessionId, generation, active) => browserInvoke('anywhere:browser-guest:panel-active', sessionId, generation, active),
      destroy: sessionId => browserInvoke('anywhere:browser:destroy', sessionId),
      onBrowserEvent(callback) { const listener = (_event, value) => callback(value); ipcRenderer.on('anywhere:browser:event', listener); return () => ipcRenderer.removeListener('anywhere:browser:event', listener); },
      credentialList: async () => [],
    },
  });
} else {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { BrowserGuestManager } = require('../dist/browser/guest-manager');
  const { setupBrowserIpc } = require('../dist/browser/ipc');
  const { installWebviewGuestHooks } = require('../dist/browser/webview-guest-security');
  const profile = process.env.ANYWHERE_TEST_PROFILE;
  assert.ok(profile && path.basename(profile).startsWith('anywhere-electron-e2e-'), 'Use run-browser-app.cjs to supply a temporary profile');
  assert.equal(fs.realpathSync(profile), profile, 'The temporary profile must be a real path');
  app.setName('anywhere-workbench-layout-test');
  for (const key of ['userData', 'sessionData']) app.setPath(key, profile);
  app.setPath('cache', path.join(profile, 'cache'));
  for (const flag of ['use-mock-keychain', 'disable-background-networking', 'disable-component-update', 'disable-gpu', 'no-proxy-server']) app.commandLine.appendSwitch(flag);
  const dnsHost = 'site-not-found.invalid';
  const dnsUrl = `http://${dnsHost}/missing?fixture=private#fragment`;
  app.commandLine.appendSwitch('host-resolver-rules', `MAP ${dnsHost} ~NOTFOUND`);
  app.on('window-all-closed', () => {});

  let win, fixture, browserManager, origin = '', fixtureLog = '', fixtureSessionId = 'local-history', runtimeStage = 'workbench-ui';
  const blockedNetwork = [], rendererErrors = [], mainErrors = [], geometryEvidence = [];
  app.on('session-created', current => {
    current.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    current.webRequest.onBeforeRequest((details, callback) => {
      let allowed = ['about:', 'data:', 'blob:'].some(prefix => details.url.startsWith(prefix));
      try {
        const url = new URL(details.url);
        // Permit only the fixture DNS navigation so Chromium's resolver can return its native error.
        allowed ||= (!!origin && url.origin === origin)
          || (details.resourceType === 'mainFrame' && url.origin === `http://${dnsHost}`
            && url.pathname === '/missing' && url.search === '?fixture=private');
      } catch {}
      if (!allowed) blockedNetwork.push(details.url.split('?')[0]);
      callback({ cancel: !allowed });
    });
  });

  const q = JSON.stringify;
  async function js(source) {
    let receipt;
    try {
      receipt = await win.webContents.executeJavaScript(`(async () => {
        try { return { ok: true, value: await (0, eval)(${JSON.stringify(source)}) }; }
        catch (error) { return { ok: false, error: { name: String(error?.name || 'Error'), message: String(error?.message || error), stack: String(error?.stack || '') }, dom: {
          regions: [...document.querySelectorAll('[role="region"]')].map(el => ({ label: el.getAttribute('aria-label'), hidden: el.getAttribute('aria-hidden'), rect: el.getBoundingClientRect().toJSON() })),
          buttons: [...document.querySelectorAll('[role="tabpanel"][aria-hidden="false"] button')].map(el => ({ text: el.textContent.trim(), label: el.getAttribute('aria-label'), haspopup: el.getAttribute('aria-haspopup'), expanded: el.getAttribute('aria-expanded'), controls: el.getAttribute('aria-controls'), disabled: el.disabled, inert: !!el.closest('[inert]'), hidden: !!el.closest('[aria-hidden="true"]'), visibility: getComputedStyle(el).visibility, transition: getComputedStyle(el).transition, matchedVisibilityRules: getComputedStyle(el).visibility === 'hidden' ? (() => { const matches = []; const walk = rules => { for (const rule of rules) { if (rule.selectorText && rule.style && (rule.style.visibility || rule.style.transitionProperty === 'all')) { try { if (el.matches(rule.selectorText)) matches.push({ selector: rule.selectorText, visibility: rule.style.visibility, transition: rule.style.transition }); } catch {} } if (rule.cssRules) walk(rule.cssRules); } }; for (const sheet of document.styleSheets) { try { walk(sheet.cssRules); } catch {} } return matches; })() : [], visibilityTrace: getComputedStyle(el).visibility === 'hidden' ? (() => { const trace = []; for (let parent = el; parent; parent = parent.parentElement) trace.push({ tag: parent.tagName, role: parent.getAttribute('role'), className: parent.className, style: parent.getAttribute('style'), visibility: getComputedStyle(parent).visibility }); return trace; })() : [], rect: el.getBoundingClientRect().toJSON() }))
        } }; }
      })()`);
    } catch (cause) {
      throw new Error(`Renderer transport failed: ${cause.message}\nScript tail:\n${source.slice(-2200)}`, { cause });
    }
    if (!receipt || receipt.ok !== true) {
      const detail = receipt?.error || { name: 'InvalidReceipt', message: 'Renderer did not return an evaluation receipt', stack: '' };
      const error = new Error(`Renderer ${detail.name}: ${detail.message}\nRenderer stack:\n${detail.stack}\nDOM context:\n${JSON.stringify(receipt?.dom || {})}\nScript tail:\n${source.slice(-2200)}`);
      error.rendererError = detail;
      throw error;
    }
    return receipt.value;
  }
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, label) {
    const deadline = Date.now() + 6500;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(25);
    }
    throw new Error(`Timed out: ${label}`);
  }
  // Shared renderer helpers inspect the real mounted app. No Vue internals or
  // source text is consulted, and no business state is injected into the page.
  const DOM = `
    const visible = el => !!el && el.getBoundingClientRect().width > 1 && el.getBoundingClientRect().height > 1 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[inert],[aria-hidden="true"]');
    const name = el => el.getAttribute('aria-label') || el.textContent.trim() || el.getAttribute('title') || '';
    const one = (items, label) => { if (items.length !== 1) throw new Error(label + ': expected one element, got ' + items.length); return items[0]; };
    const list = () => one([...document.querySelectorAll('[role="tablist"]')].filter(el => visible(el) && name(el) === '工作面板'), 'workbench tablist');
    const tabs = () => [...list().querySelectorAll('[role="tab"]')];
    const selected = () => one(tabs().filter(el => el.getAttribute('aria-selected') === 'true'), 'selected workbench tab');
    const panel = () => document.getElementById(selected().getAttribute('aria-controls'));
    const launcherBody = () => one([...panel().querySelectorAll('[aria-label="新建面板"]')].filter(visible), 'New tab launcher');
    const button = label => one([...document.querySelectorAll('button,[role="button"]')].filter(el => visible(el) && name(el) === label), 'button ' + label);
    const toggle = () => one([...document.querySelectorAll('button[aria-expanded]')].filter(el => visible(el) && ['展开侧栏','收起侧栏'].includes(name(el))), 'workspace toggle');
    const fileRegion = label => one([...panel().querySelectorAll('[role="region"][aria-label]')].filter(el=>el.getAttribute('aria-label')===label), 'file viewer region '+label);
    const treeToggles = () => [...panel().querySelectorAll('button[aria-expanded][aria-controls]')].filter(el=>visible(el)&&['收起文件树','展开文件树'].includes(name(el)));
    const treeToggle = () => one(treeToggles(), 'unique visible file-tree toggle');
    const innerFiles = () => [...fileRegion('文件内容').querySelectorAll('[draggable="true"][title]')].filter(el=>visible(el)&&el.title.includes('：')).map(el=>({title:el.title,text:el.textContent.trim(),id:el.id}));
    const rect = el => { const r=el.getBoundingClientRect(); return { x:r.x, y:r.y, left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width, height:r.height, cx:r.x+r.width/2, cy:r.y+r.height/2 }; };
    const card = el => {
      for (let current=el; current && current!==document.body; current=current.parentElement) {
        const r=current.getBoundingClientRect(), s=getComputedStyle(current);
        if (r.height > innerHeight * .5 && r.top >= 35 && (parseFloat(s.borderTopWidth)>0 || parseFloat(s.borderTopLeftRadius)>=10)) return current;
      }
      throw new Error('No large bordered/rounded content card around semantic content');
    };
  `;
  const read = expression => js(`(() => { ${DOM}\n return (${expression}); })()`);
  async function click(expression, double = false) {
    // CDP targets the renderer directly; also transfer the real embedding
    // widget focus back from any native webview before delivering root input.
    win.webContents.focus();
    // Paint the hidden host before sending native input using the current layout.
    await win.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
    const point = await read(`(() => {
      const el=${expression}; if (!visible(el)) throw new Error('Target is not visible');
      const r=rect(el), x=Math.round(r.cx), y=Math.round(r.cy), hit=document.elementFromPoint(x,y);
      window.__workbenchClickEvents=[];
      for(const type of ['mousedown','mouseup','click'])document.addEventListener(type,event=>window.__workbenchClickEvents.push({type,trusted:event.isTrusted,intended:el.contains(event.target),label:event.target?.closest('button')?.getAttribute('aria-label')}),{capture:true,once:true});
      return { x,y,hit:el.contains(hit),target:hit?.outerHTML.slice(0,250) };
    })()`);
    assert.equal(point.hit, true, `Control must receive its center click: ${point.target}`);
    // Direct Chromium input is trusted but does not depend on macOS deciding
    // which hidden Electron window currently owns native mouse delivery.
    const debuggerClient = win.webContents.debugger;
    const attachedHere = !debuggerClient.isAttached();
    if (attachedHere) debuggerClient.attach('1.3');
    try {
      for (let count = 1; count <= (double ? 2 : 1); count++) {
        await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
        await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: count });
        await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: count });
        await delay(20);
      }
    } finally { if (attachedHere) debuggerClient.detach(); }
    // Closing a native webview can pause frame delivery to the hidden host.
    // The trusted DOM receipt is the input completion fact for this fixture.
    await until(() => js(`window.__workbenchClickEvents.some(event=>event.type==='click'&&event.trusted&&event.intended)`),
      `Trusted click reaches the intended control: ${point.target}`);
  }
  async function openCloseMenu(index) {
    win.webContents.focus();
    // Paint the hidden host before sending native input using the current layout.
    await win.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
    const point = await read(`(() => { const el=tabs()[${index}]; if(!visible(el))throw new Error('Tab menu source is not visible');const r=rect(el);window.__trustedTabMenu=false;document.addEventListener('contextmenu',event=>{window.__trustedTabMenu=event.isTrusted&&el.closest('[draggable]').contains(event.target)},{capture:true,once:true});return {x:Math.round(r.cx),y:Math.round(r.cy)};})()`);
    const debuggerClient = win.webContents.debugger;
    const attachedHere = !debuggerClient.isAttached();
    if (attachedHere) debuggerClient.attach('1.3');
    try {
      await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type:'mouseMoved', ...point });
      await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type:'mousePressed', ...point, button:'right', buttons:2, clickCount:1 });
      await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type:'mouseReleased', ...point, button:'right', buttons:0, clickCount:1 });
    } finally { if (attachedHere) debuggerClient.detach(); }
    await until(() => read(`window.__trustedTabMenu && [...document.querySelectorAll('[role="menu"]')].some(el=>visible(el)&&name(el)==='关闭标签菜单')`), 'Trusted right-click opens the tab close menu');
  }
  async function checkTabCloseMenus() {
    await addNew(); await addNew();
    const before = await snapshot();
    assert.equal(before.tabs.length, 3);
    await openCloseMenu(1);
    assert.equal((await snapshot()).tabs.find(tab=>tab.selected).id, before.tabs[2].id, 'Right-click does not activate its source tab');
    await click(`one([...document.querySelectorAll('[role="menuitem"]')].filter(el=>visible(el)&&name(el)==='关闭右侧所有'),'close right tabs')`);
    await until(() => read('tabs().length===2'), 'Close right removes only tabs after the context source');
    assert.deepEqual((await snapshot()).tabs.map(tab=>tab.id), before.tabs.slice(0,2).map(tab=>tab.id));
    await openCloseMenu(1);
    assert.equal(await read(`one([...document.querySelectorAll('[role="menuitem"]')].filter(el=>visible(el)&&name(el)==='关闭右侧所有'),'disabled close right').disabled`), true);
    key('Escape');
    await until(() => read(`![...document.querySelectorAll('[role="menu"]')].some(visible)`), 'Escape dismisses the menu');
    await openCloseMenu(0);
    await click(`one([...document.querySelectorAll('[role="menuitem"]')].filter(el=>visible(el)&&name(el)==='关闭其他所有'),'close other tabs')`);
    await until(() => read('tabs().length===1'), 'Close others preserves its context source');
    assert.equal((await snapshot()).tabs[0].id, before.tabs[0].id);
    await openCloseMenu(0);
    await click(`one([...document.querySelectorAll('[role="menuitem"]')].filter(el=>visible(el)&&name(el)==='关闭当前'),'close current tab')`);
    await until(() => read(`toggle().getAttribute('aria-expanded')==='false'`), 'Context closing the last tab collapses the workbench');
    await reopen();
    console.log('PASS trusted tab context menus: current/right/others, disabled empty target, no activation on open, Escape and last-tab collapse');
  }
  function key(keyCode, modifiers = []) {
    win.webContents.focus();
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }
  async function replaceInputText(expression, text, label) {
    win.webContents.focus();
    // Focus the actual native form control directly. A prompt may still be
    // animating geometrically, so an extra pointer click is neither required
    // for keyboard editing nor a reliable way to establish its text selection.
    const selection = await read(`(() => {
      const input=${expression};
      if(!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement))throw new Error('Text replacement requires an actual input/textarea');
      input.focus();
      input.setSelectionRange(0,input.value.length);
      window.__workbenchInputReceipt=null;
      input.addEventListener('input',event=>{window.__workbenchInputReceipt={trusted:event.isTrusted,inputType:event.inputType,data:event.data};},{once:true});
      return {focused:document.activeElement===input,start:input.selectionStart,end:input.selectionEnd,length:input.value.length};
    })()`);
    assert.equal(selection.focused, true, `${label}: input owns actual DOM focus`);
    assert.equal(selection.start, 0, `${label}: replacement selection starts at the first UTF-16 unit`);
    assert.equal(selection.end, selection.length, `${label}: replacement selection covers the entire existing value`);
    await win.webContents.insertText(text);
    await until(() => read(`(${expression}).value===${q(text)}`), `${label}: trusted insertion replaces rather than appends text`);
    const receipt = await js('window.__workbenchInputReceipt');
    assert.equal(receipt?.trusted, true, `${label}: text arrives through a trusted native input event`);
    console.log('Workbench input replacement:', JSON.stringify({ label, originalLength: selection.length, selectionStart: selection.start, selectionEnd: selection.end, insertedLength: text.length, trusted: receipt.trusted }));
  }
  async function snapshot() {
    return read(`({ expanded:toggle().getAttribute('aria-expanded'), tabs:tabs().map(el=>({id:el.id,title:name(el),selected:el.getAttribute('aria-selected')==='true',controls:el.getAttribute('aria-controls')})) })`);
  }
  async function ready(expand = true) {
    await until(() => read(`!!document.querySelector('[contenteditable="true"]') && !!document.querySelector('[role="tablist"][aria-label="工作面板"]') && !![...document.querySelectorAll('button[aria-expanded]')].find(el=>['展开侧栏','收起侧栏'].includes(name(el)))`), 'bound fixture chat and workbench mounted');
    assert.equal(await js('location.hash'), '#/chat/' + fixtureSessionId);
    if (!expand) return;
    if (await read(`toggle().getAttribute('aria-expanded')`) === 'false') await click('toggle()');
    await until(() => read(`tabs().length > 0 && visible(panel())`), 'expanded workbench owns a real active tabpanel');
  }
  async function assertUnopenedWorkbench(label) {
    await ready(false);
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const state = await read(`({expanded:toggle().getAttribute('aria-expanded'),
      tabs:document.querySelectorAll('[role="tablist"][aria-label="工作面板"] [role="tab"]').length,
      panels:document.querySelector('[role="tablist"][aria-label="工作面板"]').closest('.side-dock').querySelectorAll('[role="tabpanel"]').length,
      savedPanels:Object.keys(localStorage).filter(key=>key.startsWith('anywhere.workbench.v1.')&&key.includes(${q(fixtureSessionId)}))
        .flatMap(key=>JSON.parse(localStorage.getItem(key)).panels).length})`);
    assert.deepEqual(state, { expanded: 'false', tabs: 0, panels: 0, savedPanels: 0 }, `${label}: a fresh session stays collapsed without creating even a hidden or persisted New tab`);
    await measureCollapsed(label);
  }
  async function launcher(expectedTitle = '新标签页') {
    await until(() => read(`name(selected())===${q(expectedTitle)} && visible(panel()) && !![...panel().querySelectorAll('[aria-label="新建面板"]')].find(visible)`), 'New tab contains its entry-card launcher');
    const state = await read(`(() => {
      const root=launcherBody(),heading=one([...root.querySelectorAll('h2,[role="heading"][aria-level="2"]')].filter(el=>visible(el)&&name(el)==='新建面板'), 'launcher heading');
      const text=document.createRange();text.selectNodeContents(heading);
      return {title:name(selected()),linked:panel()?.getAttribute('aria-labelledby')===selected().id,launcher:rect(root),heading:rect(text),
        textboxes:[...root.querySelectorAll('input,textarea,[role="textbox"],[contenteditable="true"]')].filter(visible).length,
        options:[...root.querySelectorAll('button')].filter(visible).map(name),
        menus:[...document.querySelectorAll('[role="menu"],[role="menuitem"]')].filter(visible).map(name)};
    })()`);
    assert.equal(state.title, expectedTitle);
    assert.equal(state.linked, true, 'The real New tab owns its accessible tabpanel');
    assert.equal(state.textboxes, 0, 'New tab contains entry cards without a path/URL textbox; resource panels keep their own controls');
    assert.ok(Math.abs(state.heading.cx - state.launcher.cx) <= 1, 'The actual 新建面板 heading text is horizontally centered in the launcher');
    for (const title of ['文件', '子智能体', '后台进程', '终端']) assert.ok(state.options.includes(title), `Launcher has ${title}`);
    assert.deepEqual(state.menus, [], '+ opens a blank tab directly, without a type menu');
  }
  async function addNew() {
    const before = await snapshot();
    await click(`button('新建标签页')`);
    await until(async () => (await snapshot()).tabs.length === before.tabs.length + 1, '+ appends exactly one tab');
    await launcher();
    const after = await snapshot();
    assert.deepEqual(after.tabs.filter(tab => before.tabs.some(old => old.id === tab.id)).map(tab => ({ id: tab.id, title: tab.title })), before.tabs.map(tab => ({ id: tab.id, title: tab.title })), '+ preserves every existing resource');
    return after;
  }
  async function category(title, expectedTitle = title) {
    await launcher();
    const before = await snapshot();
    const source = before.tabs.find(tab => tab.selected);
    await click(`one([...panel().querySelectorAll('button')].filter(el=>visible(el)&&name(el)===${q(title)}), 'launcher category')`);
    await until(() => read(`name(selected())===${q(expectedTitle)} && visible(panel()) && !panel().querySelector('[aria-label="新建面板"]')`), `${title} replaces the active launcher with a resource`);
    const after = await snapshot();
    const singleton = ['子智能体', '后台进程'].includes(title);
    const existing = singleton ? before.tabs.find(tab => tab.title === expectedTitle && tab.id !== source.id) : undefined;
    assert.equal(after.tabs.length, before.tabs.length - (existing ? 1 : 0), 'Category replaces its source instead of leaving a blank tab behind');
    // A Main-owned browser page may be projected before the launcher promise
    // resolves, so its resource ID can differ from the discarded New tab ID.
    // Every other original tab must still be present, in order, unchanged.
    assert.deepEqual(after.tabs.filter(tab => !tab.selected).map(tab => ({ id: tab.id, title: tab.title })), before.tabs.filter(tab => tab.id !== source.id && tab.id !== existing?.id).map(tab => ({ id: tab.id, title: tab.title })), 'Other tabs retain their identity and label');
    if (existing) {
      assert.equal(after.tabs.find(tab => tab.selected).id, existing.id, `${title} reuses the existing singleton`);
      assert.equal(after.tabs.filter(tab => tab.title === title).length, 1);
    }
    return after;
  }
  async function closeSelected() {
    const state = await snapshot();
    const active = state.tabs.find(tab => tab.selected);
    // Different real browser pages may have the same document title. Anchor to
    // this exact ARIA tab ID, then reveal its adjacent close control in the
    // horizontally scrollable strip before establishing real pointer hover.
    const closeControl = `one([...document.getElementById(${q(active.id)}).closest('[draggable="true"]').querySelectorAll('button')].filter(el=>name(el)===${q(`关闭 ${active.title}`)}), 'selected tab close control')`;
    await read(`(() => {
      const el=${closeControl},strip=list(),r=rect(el),bounds=rect(strip);
      if(r.left<bounds.left)strip.scrollLeft-=bounds.left-r.left;
      else if(r.right>bounds.right)strip.scrollLeft+=r.right-bounds.right;
    })()`);
    win.webContents.focus();
    // Paint the hidden host before sending native input using the current layout.
    await win.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
    const point = await read(`(() => {
      const el=${closeControl},r=rect(el),bounds=rect(list()),x=Math.round(r.cx),y=Math.round(r.cy);
      return {x,y,inside:visible(el)&&x>=Math.max(0,bounds.left)&&x<Math.min(innerWidth,bounds.right)&&y>=Math.max(0,bounds.top)&&y<Math.min(innerHeight,bounds.bottom),rect:r,strip:bounds};
    })()`);
    assert.equal(point.inside, true, `The exact tab close control must be inside its visible strip: ${JSON.stringify(point)}`);
    const debuggerClient = win.webContents.debugger;
    const attachedHere = !debuggerClient.isAttached();
    if (attachedHere) debuggerClient.attach('1.3');
    try { await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }); }
    finally { if (attachedHere) debuggerClient.detach(); }
    await until(() => read(`(() => { const el=${closeControl},r=rect(el);return el.matches(':hover')&&el.contains(document.elementFromPoint(Math.round(r.cx),Math.round(r.cy))); })()`), 'The exact tab close control is hovered and receives pointer hits');
    await click(closeControl);
    if (state.tabs.length === 1) {
      await until(() => read(`toggle().getAttribute('aria-expanded')==='false'`), 'Closing the last tab collapses the entire right side');
      const collapsed = await read(`({ visiblePanels:[...document.querySelectorAll('[role="tabpanel"]')].filter(visible).length,
        visibleLists:[...document.querySelectorAll('[role="tablist"][aria-label="工作面板"]')].filter(visible).length,
        emptyTabs:[...document.querySelectorAll('[role="tablist"][aria-label="工作面板"] [role="tab"]')].length })`);
      assert.deepEqual(collapsed, { visiblePanels: 0, visibleLists: 0, emptyTabs: 0 });
      await measureCollapsed(`last-close/${active.title}`);
    } else await until(async () => (await snapshot()).tabs.length === state.tabs.length - 1, 'Tab close removes only the selected resource');
  }
  async function reopen() {
    await click('toggle()');
    await launcher();
    assert.equal((await snapshot()).tabs.length, 1, 'Re-expanding an empty board creates exactly one New tab');
  }
  async function persistedWorkbench() {
    return js(`(() => {
      const boards=Object.keys(localStorage).filter(key=>key.startsWith('anywhere.workbench.v1.')&&key.includes(${q(fixtureSessionId)})).map(key=>JSON.parse(localStorage.getItem(key)));
      if(boards.length!==1)throw new Error('Expected one authorized current-session workbench record, got '+boards.length);
      return boards[0];
    })()`);
  }
  async function persistedPanels() { return (await persistedWorkbench()).panels; }
  async function persistedFiles() { return (await persistedPanels()).filter(item => item.kind === 'files'); }
  async function renameTab(title, viaF2) {
    const before = await snapshot(), active = before.tabs.find(tab => tab.selected);
    const storedBefore = await persistedWorkbench();
    if (viaF2) { await click('selected()'); key('F2'); }
    else await click('selected()', true);
    await until(() => read(`[...document.querySelectorAll('[role="dialog"] input')].some(visible)`), `${viaF2 ? 'F2' : 'Double click'} opens the outer-tab rename dialog`);
    const dialog = `one([...document.querySelectorAll('[role="dialog"]')].filter(el=>visible(el)&&el.querySelector('input')), 'outer tab rename dialog')`;
    assert.equal(await read(`!!((${dialog}).getAttribute('aria-label')||(${dialog}).getAttribute('aria-labelledby'))`), true, 'Rename prompt has an accessible name');
    await replaceInputText(`(${dialog}).querySelector('input')`, title, 'outer-tab rename');
    key('Enter');
    await until(() => read(`name(selected())===${q(title)} && ![...document.querySelectorAll('[role="dialog"] input')].some(visible)`), 'New UI label is applied');
    const after = await snapshot();
    assert.equal(after.tabs.find(tab => tab.selected).id, active.id, 'Renaming preserves the tab DOM identity');
    const storedAfter = await persistedWorkbench();
    const withoutCustomTitles = value => Array.isArray(value) ? value.map(withoutCustomTitles)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'customTitle').map(([key, item]) => [key, withoutCustomTitles(item)])) : value;
    assert.deepEqual(withoutCustomTitles(storedAfter), withoutCustomTitles(storedBefore), 'Only UI custom titles change; stable IDs, resources, targets, inner files, roots and ordering stay intact');
    const records = [];
    const collect = value => { if (!value || typeof value !== 'object') return; if (value.customTitle === title) records.push(value); for (const item of Object.values(value)) collect(item); };
    collect(storedAfter);
    assert.ok(records.length > 0, 'The custom label is persisted, including browser UI metadata rather than manufactured pages');
    return records.find(item => typeof item.id === 'string')?.id ?? active.id;
  }
  async function nativeDrag(from, to, label) {
    const hit = await js(`!!document.elementFromPoint(${Math.round(from.x)},${Math.round(from.y)})`);
    assert.equal(hit, true, `${label}: drag starts on an actual renderer hit target`);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x), y: Math.round(from.y) });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(from.x), y: Math.round(from.y), button: 'left', clickCount: 1 });
    for (const fraction of [.1, .25, .4, .6, .8, 1]) {
      win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + (to.x - from.x) * fraction), y: Math.round(from.y + (to.y - from.y) * fraction), button: 'left' });
      await delay(20);
    }
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(to.x), y: Math.round(to.y), button: 'left', clickCount: 1 });
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  }
  async function trustedTabDrag(from, to, label) {
    const debuggerClient = win.webContents.debugger;
    const attachedHere = !debuggerClient.isAttached();
    if (attachedHere) debuggerClient.attach('1.3');
    let dragData;
    const onMessage = (_event, method, params) => { if (method === 'Input.dragIntercepted') dragData = params.data; };
    debuggerClient.on('message', onMessage);
    try {
      await debuggerClient.sendCommand('Input.setInterceptDrags', { enabled: true });
      await js(`window.__workbenchDndEvents=[];for(const type of ['dragstart','drop','dragend'])document.addEventListener(type,event=>window.__workbenchDndEvents.push({type,trusted:event.isTrusted}),{capture:true,once:true});void 0`);
      await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
      await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
      for (const fraction of [.15, .35, .65, 1]) {
        await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (to.x - from.x) * fraction, y: from.y + (to.y - from.y) * fraction, button: 'left', buttons: 1 });
        if (dragData) break;
      }
      await until(() => !!dragData, `${label}: Chromium intercepts the actual trusted HTML5 dragstart`);
      assert.ok(dragData.items.length > 0, `${label}: drag payload comes from the production dragstart handler`);
      for (const type of ['dragEnter', 'dragOver', 'drop']) await debuggerClient.sendCommand('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: dragData });
      await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
      const events = await js('window.__workbenchDndEvents');
      assert.ok(events.some(event => event.type === 'dragstart' && event.trusted), `${label}: dragstart is trusted`);
      assert.ok(events.some(event => event.type === 'drop' && event.trusted), `${label}: drop is trusted`);
      console.log('Workbench trusted HTML5 drag:', JSON.stringify({ label, mimeTypes: dragData.items.map(item => item.mimeType), events }));
    } finally {
      await debuggerClient.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
      await debuggerClient.sendCommand('Input.setInterceptDrags', { enabled: false });
      debuggerClient.removeListener('message', onMessage);
      if (attachedHere) debuggerClient.detach();
    }
  }
  async function prepareWideWorkbench(preferredWidth = 620) {
    const geometry = await read(`(() => {
      const editor=one([...document.querySelectorAll('[contenteditable="true"]')].filter(el=>visible(el)&&!el.closest('[role="tabpanel"]')), 'chat editor');
      let split=editor.parentElement;while(split&&!split.contains(panel()))split=split.parentElement;
      const separator=one([...split.children].filter(el=>el.getAttribute('role')==='separator'&&visible(el)), 'outer separator');
      return {separator:rect(separator),right:rect(split.lastElementChild),width:rect(split).width};
    })()`);
    const target = Math.min(preferredWidth, geometry.width - geometry.separator.width - 420);
    assert.ok(target >= 400, 'The wide interaction viewport supplies room for several real tab rows');
    const delta = geometry.right.width - target;
    if (Math.abs(delta) > 1) await nativeDrag({ x: geometry.separator.cx, y: 500 }, { x: geometry.separator.cx + delta, y: 500 }, 'prepare wide workbench through its gutter');
    await until(async () => Math.abs(await outerPaneWidth() - target) <= 1, 'Trusted preparation drag reaches the budgeted outer width');
  }
  async function reorderOuterTabs(fromIndex, toIndex, label) {
    const before = await snapshot(), storedBefore = await persistedWorkbench();
    assert.ok(before.tabs.length > 1 && before.tabs[fromIndex] && before.tabs[toIndex]);
    const points = await read(`(() => {
      const source=tabs()[${fromIndex}],target=tabs()[${toIndex}];
      const draggable=source.closest('[draggable="true"]');
      if(!draggable||!list().contains(draggable))throw new Error('Every outer tab must expose an actual draggable row');
      const a=rect(source),b=rect(target);
      return {from:{x:a.cx,y:a.cy},to:{x:b.left+b.width*.25,y:b.cy},sourceHit:source.contains(document.elementFromPoint(a.cx,a.cy)),targetHit:target.contains(document.elementFromPoint(b.left+b.width*.25,b.cy))};
    })()`);
    assert.equal(points.sourceHit, true, `${label}: source tab is visible`);
    assert.equal(points.targetHit, true, `${label}: target tab is visible`);
    const expected = [...before.tabs]; expected.splice(toIndex, 0, expected.splice(fromIndex, 1)[0]);
    await trustedTabDrag(points.from, points.to, label);
    await until(async () => JSON.stringify((await snapshot()).tabs.map(item => item.id)) === JSON.stringify(expected.map(item => item.id)), `${label}: trusted tab drag changes the real order`);
    assert.equal((await snapshot()).tabs.find(item => item.selected).id, before.tabs.find(item => item.selected).id, 'Dragging reorders without changing the selected resource');
    const storedAfter = await persistedWorkbench();
    assert.notDeepEqual(storedAfter, storedBefore, 'The reorder writes actual canonical UI layout metadata');
    assert.deepEqual(storedAfter.panels.map(item => item.id).sort(), storedBefore.panels.map(item => item.id).sort(), 'Reordering preserves every persisted non-browser resource identity');
    const titles = expected.map(item => item.title), active = before.tabs.find(item => item.selected).title;
    await reloadFixtureDocument();
    await until(async () => JSON.stringify((await snapshot()).tabs.map(item => item.title)) === JSON.stringify(titles), `${label}: live resource projection restores the exact persisted order and titles`);
    assert.deepEqual((await snapshot()).tabs.map(item => item.title), titles, 'Outer order and custom titles survive a real document reload, including live browser metadata');
    assert.equal(await read('name(selected())'), active, 'Selected outer resource survives reorder and reload');
    assert.deepEqual((await persistedPanels()).map(item => item.id).sort(), storedBefore.panels.map(item => item.id).sort(), 'Reload keeps stable persisted identities instead of manufacturing replacements');
  }
  function assertNoShadow(value, label) {
    assert.equal(value, 'none', `${label}: the outer card has no additional box shadow`);
  }
  async function assertOuterHeader(label, bodyTop) {
    const controls = await read(`(() => {
      const active=selected();
      const regions=[...document.querySelectorAll('*')].filter(el=>visible(el)&&getComputedStyle(el).webkitAppRegion==='drag');
      return [toggle(),button('新建标签页'),active,button('关闭 '+name(active))].map(el=>{
        const r=rect(el),clipping=[];
        for(let parent=el.parentElement;parent&&parent!==document.body;parent=parent.parentElement){
          const s=getComputedStyle(parent),p=rect(parent);
          if(/hidden|clip|auto|scroll/.test(s.overflowX)&&(r.left<p.left-1||r.right>p.right+1))clipping.push({axis:'horizontal',ancestor:p,control:r});
          if(/hidden|clip|auto|scroll/.test(s.overflowY)&&(r.top<p.top-1||r.bottom>p.bottom+1))clipping.push({axis:'vertical',ancestor:p,control:r});
        }
        return {name:name(el),rect:r,width:innerWidth,hit:el.contains(document.elementFromPoint(r.cx,r.cy)),clipping,region:getComputedStyle(el).webkitAppRegion,
          dragOverlaps:regions.filter(item=>{const d=rect(item);return Math.min(r.right,d.right)-Math.max(r.left,d.left)>.5&&Math.min(r.bottom,d.bottom)-Math.max(r.top,d.top)>.5;}).map(item=>rect(item))};
      });
    })()`);
    for (const control of controls) {
      assert.equal(control.hit, true, `${label}: outer header control receives its click (${control.name})`);
      assert.deepEqual(control.clipping, [], `${label}: outer header remains completely unclipped (${control.name})`);
      assert.deepEqual(control.dragOverlaps, [], `${label}: native titlebar drag never covers controls (${control.name})`);
      assert.notEqual(control.region, 'drag');
      assert.ok(control.rect.top >= 0 && control.rect.bottom <= bodyTop + 1 && control.rect.left >= 0 && control.rect.right <= control.width + 1, `${label}: outer header control stays within the window/header (${control.name})`);
    }
  }
  async function measureFileViewer(label, treeExpanded = true, automaticDisabled = false) {
    await until(() => read(`treeToggles().length === 1 && treeToggle().getAttribute('aria-expanded') === '${treeExpanded}'`),
      `${label}: file-viewer control reflects the restored tree state`);
    const geometry = await read(`(() => {
      const tree=fileRegion('文件树'),content=fileRegion('文件内容'),root=panel();
      const describe=el=>{const s=getComputedStyle(el);return {rect:rect(el),background:s.backgroundColor,border:s.borderTopColor,borderWidth:parseFloat(s.borderTopWidth),borderStyle:s.borderTopStyle,shadow:s.boxShadow,radii:[s.borderTopLeftRadius,s.borderTopRightRadius,s.borderBottomLeftRadius,s.borderBottomRightRadius].map(parseFloat)};};
      const contentCard=card(content),treeCard=${treeExpanded}?card(tree):null;
      if(treeCard&&treeCard===contentCard)throw new Error('File tree and content must own separate cards, not one giant dock card');
      const cards=[treeCard,contentCard].filter(Boolean),outer=[];
      const probe=document.createElement('span');probe.style.cssText='position:fixed;visibility:hidden;background:var(--color-bg-secondary)';document.body.append(probe);const shellBackground=getComputedStyle(probe).backgroundColor;probe.remove();
      for(let el=root;el&&el!==document.body;el=el.parentElement){
        const r=rect(el),s=getComputedStyle(el);
        if(r.top<35||r.height<innerHeight*.5)continue;
        if(cards.every(child=>el.contains(child))&&!cards.includes(el))outer.push({tag:el.tagName,rect:r,background:s.backgroundColor,borderWidth:parseFloat(s.borderTopWidth),radius:parseFloat(s.borderTopLeftRadius),shadow:s.boxShadow});
      }
      const control=treeToggle(),controlled=document.getElementById(control.getAttribute('aria-controls'));
      const a=rect(control),hit=document.elementFromPoint(a.cx,a.cy);
      const fileRows=[...content.querySelectorAll('[draggable="true"][title]')].filter(el=>visible(el)&&el.title.includes('：')).map(el=>{
        const r=rect(el);let left=r.left,right=r.right;
        for(let parent=el.parentElement;parent&&content.contains(parent);parent=parent.parentElement){const s=getComputedStyle(parent),p=rect(parent);if(/hidden|clip|auto|scroll/.test(s.overflowX)){left=Math.max(left,p.left);right=Math.min(right,p.right);}}
        return {...r,left,right,width:Math.max(0,right-left)};
      }).filter(r=>r.width>1);
      const directoryControls=[...tree.querySelectorAll('button[aria-label]')].filter(el=>visible(el)&&name(el).startsWith('浏览工作空间：')).map(rect);
      const editor=one([...document.querySelectorAll('[contenteditable="true"]')].filter(el=>visible(el)&&!el.closest('[role="tabpanel"]')), 'main chat editor');
      const chat=card(editor),chatStyle=getComputedStyle(chat);
      return {tree:treeCard?describe(treeCard):null,content:describe(contentCard),outer,shellBackground,chat:{rect:rect(chat),radii:[chatStyle.borderTopLeftRadius,chatStyle.borderTopRightRadius,chatStyle.borderBottomLeftRadius,chatStyle.borderBottomRightRadius].map(parseFloat),shadow:chatStyle.boxShadow},
        toggle:{rect:a,name:name(control),expanded:control.getAttribute('aria-expanded'),disabled:control.disabled||control.getAttribute('aria-disabled')==='true',hit:control.contains(hit),controls:!!controlled&&(controlled===tree||controlled.contains(tree)||tree.contains(controlled)),count:[...root.querySelectorAll('button[aria-expanded][aria-controls]')].filter(el=>visible(el)&&['收起文件树','展开文件树'].includes(name(el))).length},
        fileRows,directoryControls,treeVisible:visible(tree),viewport:{width:innerWidth,height:innerHeight}};
    })()`);
    assert.equal(geometry.toggle.count, 1, `${label}: exactly one file-tree toggle is rendered in its correct header`);
    assert.equal(geometry.toggle.disabled, automaticDisabled, `${label}: automatic space constraint alone disables the tree toggle`);
    if (!automaticDisabled) assert.equal(geometry.toggle.hit, true, `${label}: the enabled tree toggle receives its center click`);
    assert.equal(geometry.toggle.controls, true, `${label}: aria-controls identifies this viewer's tree`);
    assert.equal(geometry.toggle.expanded, String(treeExpanded), `${label}: aria-expanded describes the real tree state`);
    assert.equal(geometry.treeVisible, treeExpanded, `${label}: file tree visibility matches the control`);
    for (const [kind, value] of [['tree', geometry.tree], ['content', geometry.content]]) {
      if (!value) continue;
      for (const radius of value.radii) assert.ok(Math.abs(radius - 12) <= .5, `${label}: ${kind} keeps its own 12px corners`);
      assert.ok(value.borderWidth > 0 && value.borderWidth <= 1.5 && value.borderStyle === 'solid', `${label}: ${kind} keeps its fine card border`);
      assert.notEqual(value.background, 'rgba(0, 0, 0, 0)', `${label}: ${kind} has a real theme surface`);
      assert.ok(value.rect.left >= 0 && value.rect.right <= geometry.viewport.width + 1 && value.rect.bottom <= geometry.viewport.height + 1, `${label}: ${kind} card is not clipped by the window`);
    }
    for (const outer of geometry.outer) {
      assert.equal(outer.borderWidth, 0, `${label}: files have no third giant outer border: ${JSON.stringify(outer)}`);
      assert.equal(outer.shadow, 'none', `${label}: files have no giant outer shadow card`);
      assert.ok(outer.radius <= .5, `${label}: the dock does not wrap files in a third rounded card`);
      assert.ok(outer.background === 'rgba(0, 0, 0, 0)' || outer.background === geometry.shellBackground, `${label}: the surrounding dock exposes the shell instead of a giant primary background card`);
    }
    if (treeExpanded) {
      assert.ok(geometry.tree.rect.right < geometry.content.rect.left, `${label}: tree/content are two side-by-side cards`);
      assert.ok(Math.abs(geometry.tree.rect.top - geometry.content.rect.top) <= 1, `${label}: file cards share a top edge`);
      assert.ok(Math.abs(geometry.tree.rect.bottom - geometry.content.rect.bottom) <= 1, `${label}: file cards share a bottom edge`);
      assert.ok(geometry.directoryControls.some(control => control.right <= geometry.toggle.rect.left + 1 && Math.min(control.bottom, geometry.toggle.rect.bottom) > Math.max(control.top, geometry.toggle.rect.top)), `${label}: expanded tree button is to the right of its directory selector`);
    } else {
      assert.ok(geometry.toggle.rect.left >= geometry.content.rect.left && geometry.toggle.rect.left - geometry.content.rect.left <= 40, `${label}: collapsed button moves to the far left of the content/FileTabs header`);
      assert.ok(geometry.toggle.rect.top >= geometry.content.rect.top && geometry.toggle.rect.top - geometry.content.rect.top <= 40, `${label}: collapsed button remains in the header, including with zero files`);
      for (const row of geometry.fileRows) assert.ok(geometry.toggle.rect.right <= row.left + 1, `${label}: collapsed tree button precedes every inner FileTab`);
    }
    for (const radius of geometry.chat.radii) assert.ok(Math.abs(radius - 12) <= .5, `${label}: chat retains its rounded card beside the file viewer`);
    assertNoShadow(geometry.chat.shadow, `${label}: chat beside FileViewer`);
    await assertOuterHeader(label, geometry.chat.rect.top);
    geometryEvidence.push({ label, files: true, treeExpanded, treeWidth: geometry.tree?.rect.width ?? 0, contentWidth: geometry.content.rect.width, outerCardCount: 0 });
    return geometry;
  }
  async function fileViewerSnapshot() {
    await until(() => read('treeToggles().length === 1'), 'The file-viewer tree control has mounted');
    // Stable panels inherit visibility from the active outer tab. Let the
    // activation paint before measuring controls with CSS transitions, rather
    // than sampling transition progress zero while cached file text exists.
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    return read(`({outerId:selected().id,title:name(selected()),treeExpanded:treeToggle().getAttribute('aria-expanded')==='true',
      treeWidth:rect(fileRegion('文件树')).width,treeText:fileRegion('文件树').textContent.trim(),files:innerFiles().map(item=>({title:item.title,text:item.text})),
      editor:[...fileRegion('文件内容').querySelectorAll('[contenteditable="true"]')].filter(visible).map(el=>el.textContent).join('')})`);
  }
  async function selectViewerWorkspace(deviceName, directory) {
    const observeOthers = `(() => ({main:[...document.querySelectorAll('main button[aria-label]')].filter(el=>!el.closest('[role="tabpanel"]')&&name(el).startsWith('切换当前目录：')).map(name),
      viewers:[...document.querySelectorAll('[role="tabpanel"]')].filter(el=>el!==panel()&&el.querySelector('[role="region"][aria-label="文件树"]')).map(el=>({id:el.id,tree:el.querySelector('[aria-label="文件树"]').textContent.trim(),files:[...el.querySelectorAll('[draggable="true"][title]')].filter(item=>item.title.includes('：')).map(item=>item.title)}))}))()`;
    const before = await read(observeOthers);
    await click(`one([...fileRegion('文件树').querySelectorAll('button[aria-label]')].filter(el=>visible(el)&&name(el).startsWith('浏览工作空间：')), 'viewer combined workspace picker')`);
    const menu = `one([...document.querySelectorAll('[role="dialog"][aria-label]')].filter(el=>visible(el)&&name(el)==='浏览工作空间'), 'current viewer workspace menu')`;
    await until(() => read(`[...document.querySelectorAll('[role="dialog"][aria-label]')].some(el=>visible(el)&&name(el)==='浏览工作空间')`), 'Viewer workspace menu opens under its own accessible name');
    const option = `one([...(${menu}).querySelectorAll('button')].filter(el=>visible(el)&&!el.disabled&&el.textContent.includes(${q(directory)})&&el.textContent.includes(${q(deviceName)})), 'workspace option with matching path and device')`;
    await until(() => read(`[...(${menu}).querySelectorAll('button')].some(el=>visible(el)&&!el.disabled&&el.textContent.includes(${q(directory)})&&el.textContent.includes(${q(deviceName)}))`), 'Viewer directory menu exposes enabled authorized metadata path/device choices');
    await click(option);
    const basename = directory.split('/').pop();
    await until(() => read(`fileRegion('文件树').textContent.includes(${q(basename)})&&[...fileRegion('文件树').querySelectorAll('[title]')].some(el=>visible(el)&&el.getAttribute('title')==='alpha.txt')`), 'Current viewer actually browses the selected location');
    assert.deepEqual(await read(observeOthers), before, 'A viewer location change leaves the left work position and every other mounted viewer untouched');
  }
  async function createFileViewerAt(deviceName, directory) {
    await category('文件', '文件查看');
    // Exercise the existing combined workspace menu. Every option carries its
    // device and path; there is no new production picker, Newtab address form,
    // openTarget injection, or direct mutation of Vue state.
    const other = deviceName === '夹具设备 A'
      ? ['夹具设备 B', '/fixture-b/workspace-b'] : ['夹具设备 A', '/fixture-a/workspace-a'];
    await selectViewerWorkspace(...other);
    await selectViewerWorkspace(deviceName, directory);
  }
  async function openInnerFile(filename) {
    const before = await snapshot(), outer = before.tabs.find(item => item.selected);
    await click(`one([...fileRegion('文件树').querySelectorAll('[title]')].filter(el=>visible(el)&&el.getAttribute('title')===${q(filename)}), 'tree file ${filename}')`);
    await until(() => read(`innerFiles().some(item=>item.text.includes(${q(filename)})) && [...fileRegion('文件内容').querySelectorAll('[contenteditable="true"]')].some(el=>el.textContent.includes(${q(filename)}))`), `Nested FileTabs opens ${filename}`);
    const after = await snapshot();
    assert.deepEqual(after.tabs, before.tabs, 'Opening files uses nested FileTabs and never creates or retitles outer FileViewers');
    assert.equal(after.tabs.find(item => item.selected).id, outer.id, 'File content keeps the outer viewer identity');
  }
  async function checkTreeCollapse(label, empty = false) {
    const initial = await fileViewerSnapshot();
    if (empty) assert.equal(initial.files.length, 0, 'Zero-file viewer is covered before any document opens');
    let geometry = await measureFileViewer(label + '/expanded');
    await click('treeToggle()');
    await until(() => read(`treeToggle().getAttribute('aria-expanded')==='false'`), 'Manual tree button collapses its own viewer');
    await measureFileViewer(label + '/manual-collapsed', false);
    const collapsed = await fileViewerSnapshot();
    assert.deepEqual(collapsed.files, initial.files, 'Collapsing the tree preserves every inner file');
    assert.equal(collapsed.editor, initial.editor, 'Collapsing preserves the selected inner document');
    await reloadFixtureDocument();
    await measureFileViewer(label + '/reload-collapsed', false);
    await until(async () => (await fileViewerSnapshot()).editor === initial.editor, 'Restored inner document finishes its real file read');
    const restored = await fileViewerSnapshot();
    assert.deepEqual(restored.files, initial.files, 'Inner file order survives true reload while the tree is collapsed');
    assert.equal(restored.editor, initial.editor, 'Inner active file survives true reload');
    await click('treeToggle()');
    await until(() => read(`treeToggle().getAttribute('aria-expanded')==='true'`), 'Collapsed header button expands the tree, including with zero files');
    geometry = await measureFileViewer(label + '/manual-expanded');
    assert.ok(Math.abs(geometry.tree.rect.width - initial.treeWidth) <= 1, 'Manual collapse/reload keeps this viewer’s stored expanded width');
    if (empty) return;
    const separator = await read(`rect(one([...panel().querySelectorAll('[role="separator"]')].filter(visible), 'file tree separator'))`);
    await nativeDrag({ x: separator.cx, y: separator.cy }, { x: separator.cx + 36, y: separator.cy }, label + '/resize-tree');
    geometry = await measureFileViewer(label + '/resized');
    assert.ok(geometry.tree.rect.width - initial.treeWidth > 12, 'Trusted tree gutter drag resizes the tree when there is space');
    const wider = await fileViewerSnapshot();
    await reloadFixtureDocument();
    const reloaded = await fileViewerSnapshot();
    assert.ok(Math.abs(reloaded.treeWidth - wider.treeWidth) <= 1, 'Tree width persists independently of the outer workbench width');
    const from = await read(`rect(one([...panel().querySelectorAll('[role="separator"]')].filter(visible), 'file tree separator'))`);
    const tree = await read(`rect(fileRegion('文件树'))`);
    await nativeDrag({ x: from.cx, y: from.cy }, { x: tree.left + 1, y: from.cy }, label + '/drag-narrow-collapse');
    await until(() => read(`treeToggle().getAttribute('aria-expanded')==='false'`), 'Dragging the tree sufficiently narrow automatically collapses it');
    await measureFileViewer(label + '/drag-collapsed', false);
    await reloadFixtureDocument();
    await measureFileViewer(label + '/drag-collapse-reload', false);
    await click('treeToggle()');
    await until(() => read(`treeToggle().getAttribute('aria-expanded')==='true'`), 'The moved button reopens an automatically collapsed tree');
    await measureFileViewer(label + '/drag-reopened');
  }
  async function checkAutomaticTreeCollapse(label) {
    const before = await fileViewerSnapshot(), width = await outerPaneWidth();
    assert.equal(before.treeExpanded, true, 'Automatic-collapse scenario starts with a manually expanded tree');
    assert.ok(width >= 400, 'Manual tree controls are exercised only with enough horizontal room');
    win.setContentSize(760, 1000);
    await until(() => js('innerWidth===760'), 'Narrow file-viewer viewport');
    const collapsedAndDisabled = () => read(`treeToggles().length===1 && treeToggle().getAttribute('aria-expanded')==='false' && (treeToggle().disabled||treeToggle().getAttribute('aria-disabled')==='true')`);
    await until(collapsedAndDisabled, 'Insufficient container width automatically collapses and disables the tree button');
    const narrow = await measureFileViewer(label + '/auto-narrow', false, true);
    const containerWidth = await read(`(() => {let container=fileRegion('文件树').parentElement;while(container&&!container.contains(fileRegion('文件内容')))container=container.parentElement;return rect(container).width;})()`);
    assert.ok(containerWidth < 140 + 200 + 5, 'Auto collapse is explained by actual container width below the tree/editor/gutter budget');
    assert.ok(narrow.content.rect.width >= 200 - 1, 'The disabled expansion control protects the content minimum instead of squeezing both panes');
    await reloadFixtureDocument();
    await until(collapsedAndDisabled, 'Reloaded narrow viewer mounts its disabled tree control');
    await measureFileViewer(label + '/auto-narrow-reload', false, true);
    await until(async () => (await fileViewerSnapshot()).editor === before.editor, 'Auto-collapsed viewer restores its actual inner document');
    assert.deepEqual((await fileViewerSnapshot()).files, before.files, 'Auto collapse never replaces nested FileTabs');
    // Do not force the disabled control at 240px. Restoring geometry must
    // automatically restore expansion, without turning auto state into the
    // persistent manual/drag-collapse preference tested separately.
    win.setContentSize(1600, 1000);
    await until(() => js('innerWidth===1600'), 'Restore file-viewer viewport');
    await until(() => read(`treeToggle().getAttribute('aria-expanded')==='true'&&!treeToggle().disabled&&treeToggle().getAttribute('aria-disabled')!=='true'`), 'Geometry recovery automatically restores the expanded tree and enabled control');
    await measureFileViewer(label + '/auto-wide-restored');
    const after = await fileViewerSnapshot();
    assert.ok(Math.abs(await outerPaneWidth() - width) <= 1, 'Auto collapse does not overwrite the session’s desired outer width');
    assert.ok(Math.abs(after.treeWidth - before.treeWidth) <= 1, 'Auto collapse does not overwrite this viewer’s manual tree width');
    assert.deepEqual(after.files, before.files);
    assert.equal(after.editor, before.editor);
  }
  async function chooseMainWorkspace(label) {
    const trigger = `one([...document.querySelectorAll('button')].filter(el=>visible(el)&&name(el)==='夹具项目'), 'project details button')`;
    const list = `[...document.querySelectorAll('[role="list"]')].find(el=>visible(el)&&name(el)==='项目目录')`;
    async function historyBinding() {
      const response = await fetch(`${origin}/api/sessions/metadata?id=${encodeURIComponent(fixtureSessionId)}`);
      assert.equal(response.status, 200);
      const { item } = await response.json();
      assert.equal(item.binding_state, 'bound');
      const { id, connection_id, deployment_id, product_id, engine_session_id, agent_id, workspaces, active_workspace_id } = item;
      return { id, connection_id, deployment_id, product_id, engine_session_id, agent_id, workspaces, active_workspace_id };
    }
    const history = await historyBinding();
    assert.equal(history.active_workspace_id, 'fixture-work-a');
    assert.equal(await read(`[...document.querySelectorAll('button')].filter(el=>visible(el)&&!el.closest('[role="tabpanel"]')&&(/^(切换当前目录：|Git )/.test(name(el)))).length`), 0, 'Main conversation has no directory selector or Git badge');
    const countChats = async () => (await fixtureState()).requests.filter(request => request.path === '/api/sessions/chat').length;
    const chats = await countChats();
    await js(`(${trigger}).focus()`);
    await until(() => read(`!!(${list}) && (${list}).textContent.includes(${q(label)}) && (${list}).textContent.includes('/fixture-a/workspace-a') && (${list}).textContent.includes('/fixture-b/workspace-b')`), 'Project header displays both complete project directory paths');
    assert.deepEqual(await historyBinding(), history, 'Project inspection preserves bound history and persisted directory A');
    assert.equal(await countChats(), chats, 'Inspecting project directories never submits a message');
    await js(`(${trigger}).blur()`);
    await until(() => read(`!(${list})`), 'Project details are dismissed');
  }
  async function outerPaneWidth() {
    return read(`(() => {const editor=one([...document.querySelectorAll('[contenteditable="true"]')].filter(el=>visible(el)&&!el.closest('[role="tabpanel"]')), 'main editor');let split=editor.parentElement;while(split&&!split.contains(panel()))split=split.parentElement;return rect(split.lastElementChild).width;})()`);
  }
  async function switchFixtureSession(sessionId, title, expand = true) {
    fixtureSessionId = sessionId;
    await js(`location.hash=${q('/chat/' + sessionId)}`);
    await until(() => read(`!![...document.querySelectorAll('main [title]')].find(el=>visible(el)&&el.getAttribute('title')===${q(title)})`), 'Authorized route mounts the selected fixture session header');
    await ready(expand);
  }
  async function checkSessionStorageIsolation() {
    await click(`one(tabs().filter(el=>name(el)==='持久文件视图'), 'first session viewer')`);
    await until(() => read(`fileRegion('文件内容').textContent.includes('beta.txt fixture content')`), 'First SID owns its loaded inner active file');
    const original = { tabs: (await snapshot()).tabs.map(item => item.title), ids: (await persistedPanels()).map(item => item.id), width: await outerPaneWidth(), viewer: await fileViewerSnapshot() };
    const response = await fetch(origin + '/api/sessions/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connection_id: 'builtin', window_id: 'workbench-isolation-window', selection_revision: '1', request_id: 'workbench-other-session', standalone_device_id: 'fixture-workspace-device', title: 'SID isolation fixture' }) });
    assert.equal(response.status, 200);
    const other = await response.json();
    assert.equal(other.connection_id, 'builtin', 'Both compared SIDs belong to the same fixture engine connection');
    assert.notEqual(other.id, 'local-history');
    await switchFixtureSession(other.id, 'SID isolation fixture', false);
    await assertUnopenedWorkbench('expanded-session-to-fresh-session');
    await ready();
    await launcher();
    assert.deepEqual((await snapshot()).tabs.map(item => item.title), ['新标签页'], 'Explicit expansion creates one fresh New tab without titles/order/files from the first SID');
    assert.equal((await persistedFiles()).length, 0);
    assert.ok(Math.abs(await outerPaneWidth() - original.width) > 10, 'A fresh SID does not inherit the first SID’s customized outer width');
    await prepareWideWorkbench(500);
    await renameTab('SID独立空白页', false);
    await addNew();
    runtimeStage = 'file-viewer:first-viewer';
    await createFileViewerAt('夹具设备 A', '/fixture-a/workspace-a');
    await openInnerFile('alpha.txt');
    await renameTab('SID独立文件视图', true);
    await click('treeToggle()');
    await until(() => read(`treeToggle().getAttribute('aria-expanded')==='false'`), 'Other SID owns a distinct collapsed tree');
    const second = { tabs: (await snapshot()).tabs.map(item => item.title), ids: (await persistedPanels()).map(item => item.id), width: await outerPaneWidth(), viewer: await fileViewerSnapshot() };
    assert.ok(second.ids.every(id => !original.ids.includes(id)), 'Viewer and outer-tab stable IDs are not reused across SIDs');
    await switchFixtureSession('local-history', 'Local fixture history');
    await until(() => read(`fileRegion('文件内容').textContent.includes('beta.txt fixture content')`), 'First SID restores its own beta document');
    assert.deepEqual((await snapshot()).tabs.map(item => item.title), original.tabs, 'First SID keeps its custom titles and actual outer order');
    assert.deepEqual((await persistedPanels()).map(item => item.id), original.ids, 'First SID keeps every original stable ID');
    assert.ok(Math.abs(await outerPaneWidth() - original.width) <= 1, 'First SID restores its own outer width');
    const restored = await fileViewerSnapshot();
    assert.equal(restored.treeExpanded, original.viewer.treeExpanded);
    assert.ok(Math.abs(restored.treeWidth - original.viewer.treeWidth) <= 1, 'First SID keeps its own viewer tree width');
    assert.deepEqual(restored.files, original.viewer.files, 'First SID keeps its two original nested files and order');
    assert.equal(restored.editor, original.viewer.editor, 'First SID keeps its own inner active file');
    await switchFixtureSession(other.id, 'SID isolation fixture');
    await until(() => read(`fileRegion('文件内容').textContent.includes('alpha.txt fixture content')`), 'Other SID restores its own alpha document');
    assert.deepEqual((await snapshot()).tabs.map(item => item.title), second.tabs);
    assert.deepEqual((await persistedPanels()).map(item => item.id), second.ids);
    assert.ok(Math.abs(await outerPaneWidth() - second.width) <= 1, 'Other SID retains its different outer width');
    const secondAgain = await fileViewerSnapshot();
    assert.equal(secondAgain.treeExpanded, false, 'Other SID retains its different tree-collapse state');
    assert.deepEqual(secondAgain.files, second.viewer.files);
    assert.equal(secondAgain.editor, second.viewer.editor);
    await switchFixtureSession('local-history', 'Local fixture history');
    await until(() => read(`fileRegion('文件内容').textContent.includes('beta.txt fixture content')`), 'Return to the original fixture SID for remaining checks');
  }
  async function measureLayout(label, checkLauncher = true) {
    const geometry = await read(`(() => {
      const right=card(panel());
      const editor=one([...document.querySelectorAll('[contenteditable="true"]')].filter(el=>visible(el)&&!el.closest('[role="tabpanel"]')), 'main chat editor');
      const left=card(editor);
      let split=left.parentElement; while(split&&!split.contains(right)) split=split.parentElement;
      if(!split) throw new Error('Cards do not share a layout container');
      const paneOf=el=>{ while(el.parentElement!==split) el=el.parentElement; return el; };
      const leftPane=paneOf(left), rightPane=paneOf(right);
      const describe=el=>{const s=getComputedStyle(el);return {rect:rect(el),background:s.backgroundColor,
        radii:[s.borderTopLeftRadius,s.borderTopRightRadius,s.borderBottomLeftRadius,s.borderBottomRightRadius].map(parseFloat),
        borders:['Top','Right','Bottom','Left'].map(side=>({width:parseFloat(s['border'+side+'Width']),style:s['border'+side+'Style'],color:s['border'+side+'Color']})),shadow:s.boxShadow};};
      // Resolve theme tokens as actual CSS colors, not text representations (#hex vs rgb).
      const probe=document.createElement('span'); probe.style.cssText='position:fixed;pointer-events:none;visibility:hidden;background:var(--color-bg-primary);border:1px solid var(--color-border-lighter)';
      document.body.append(probe); const ps=getComputedStyle(probe), primary=ps.backgroundColor,border=ps.borderTopColor; probe.remove();
      const selectedTab=selected();
      const controls=[toggle(),button('新建标签页'),selectedTab,button('关闭 '+name(selectedTab)),
        ...[...leftPane.querySelectorAll('button')].filter(el=>visible(el)&&rect(el).bottom<=rect(left).top)];
      const dragRegions=[...document.querySelectorAll('*')].filter(el=>visible(el)&&getComputedStyle(el).webkitAppRegion==='drag');
      const controlChecks=controls.map(el=>{
        const r=rect(el); const clipping=[];
        for(let parent=el.parentElement;parent&&parent!==document.body;parent=parent.parentElement){
          const s=getComputedStyle(parent),p=rect(parent);
          if(/hidden|clip|auto|scroll/.test(s.overflowX)&&(r.left<p.left-1||r.right>p.right+1)) clipping.push({axis:'horizontal',ancestor:parent.tagName,role:parent.getAttribute('role'),ancestorRect:p,controlRect:r,overflow:s.overflowX});
          if(/hidden|clip|auto|scroll/.test(s.overflowY)&&(r.top<p.top-1||r.bottom>p.bottom+1)) clipping.push({axis:'vertical',ancestor:parent.tagName,role:parent.getAttribute('role'),ancestorRect:p,controlRect:r,overflow:s.overflowY});
        }
        const hit=document.elementFromPoint(r.cx,r.cy);
        return {name:name(el),rect:r,hit:el.contains(hit),clipping,region:getComputedStyle(el).webkitAppRegion,
          dragOverlaps:dragRegions.filter(region=>{const d=rect(region);return Math.min(d.right,r.right)-Math.max(d.left,r.left)>.5&&Math.min(d.bottom,r.bottom)-Math.max(d.top,r.top)>.5;}).map(region=>region.tagName)};
      });
      const options=${checkLauncher}?[...panel().querySelectorAll('button')].filter(el=>visible(el)&&['文件','子智能体','后台进程','终端','浏览器'].includes(name(el))).map(el=>{
        const icon=el.querySelector('svg,img'), text=[...el.children].find(child=>child.textContent.trim()===name(el));
        if(!icon||!text)throw new Error('Launcher entry must have a visible icon and text: '+name(el));
        // Measure rendered text rather than a full-width label span: a centered
        // span with left-aligned glyphs must still fail the centering contract.
        const textRange=document.createRange();textRange.selectNodeContents(text);
        return {name:name(el),card:rect(el),icon:rect(icon),text:rect(textRange),hit:el.contains(document.elementFromPoint(rect(el).cx,rect(el).cy))};
      }):[];
      const separator=one([...split.children].filter(el=>el.getAttribute('role')==='separator'&&visible(el)), 'chat/workbench separator');
      return {label:${q(label)},viewport:{width:innerWidth,height:innerHeight},theme:document.documentElement.classList.contains('dark')?'dark':'light',
        left:describe(left),right:describe(right),primary,border,leftPane:rect(leftPane),rightPane:rect(rightPane),split:rect(split),separator:rect(separator),
        controls:controlChecks,options,documentWidth:document.documentElement.scrollWidth};
    })()`);
    const { left, right, viewport } = geometry;
    const near = (actual, expected, tolerance, what) => assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${what}: expected ${expected} ± ${tolerance}, got ${actual}`);
    for (const [side, value] of [['chat', left], ['right', right]]) {
      assert.equal(value.background, geometry.primary, `${label}: ${side} card uses theme primary`);
      for (const radius of value.radii) near(radius, 12, .5, `${side} corner radius`);
      for (const edge of value.borders) {
        assert.ok(edge.width > 0 && edge.width <= 1.5 && edge.style === 'solid', `${label}: ${side} has a fine visible border`);
        assert.equal(edge.color, geometry.border, `${label}: ${side} uses theme lighter border`);
      }
      assert.ok(value.rect.left >= 0 && value.rect.right <= viewport.width + 1 && value.rect.bottom <= viewport.height + 1, `${label}: ${side} card stays inside the viewport`);
    }
    assertNoShadow(left.shadow, `${label}: chat card`);
    assertNoShadow(right.shadow, `${label}: right card`);
    near(left.rect.left - geometry.leftPane.left, 8, 1, 'chat outer left inset');
    near(geometry.rightPane.right - right.rect.right, 8, 1, 'right card outer right inset');
    near(viewport.width - right.rect.right, 8, 1, 'right card window-edge inset');
    const gap = right.rect.left - left.rect.right;
    assert.ok(gap >= 8 && gap <= 12, `${label}: total inter-card gap must be 8–12px, got ${gap}`);
    near(left.rect.top, right.rect.top, 1, 'card top alignment');
    near(left.rect.bottom, right.rect.bottom, 1, 'card bottom alignment');
    assert.ok(left.rect.top >= 40, `${label}: cards sit below the title/header row`);
    assert.ok(geometry.separator.width >= 3 && geometry.separator.width <= gap, `${label}: draggable gutter fits between the cards`);
    assert.ok(geometry.separator.left >= left.rect.right - 1 && geometry.separator.right <= right.rect.left + 1, `${label}: gutter does not overlap card surfaces`);
    assert.ok(geometry.documentWidth <= viewport.width + 1, `${label}: window has no horizontal overflow`);
    for (const control of geometry.controls) {
      assert.equal(control.hit, true, `${label}: header control center is clickable (${control.name})`);
      assert.deepEqual(control.clipping, [], `${label}: header control is not clipped (${control.name})`);
      assert.deepEqual(control.dragOverlaps, [], `${label}: native drag regions do not cover control (${control.name})`);
      assert.notEqual(control.region, 'drag');
      assert.ok(control.rect.left >= 0 && control.rect.right <= viewport.width + 1 && control.rect.top >= 0 && control.rect.bottom <= left.rect.top + 1, `${label}: header control is fully within the header (${control.name})`);
    }
    if (checkLauncher) assert.ok(geometry.options.length >= 4, `${label}: measured actual launcher entries`);
    for (const option of geometry.options) {
      near(option.icon.cx, option.card.cx, 1, `${option.name} icon centered in entry card`);
      near(option.text.cx, option.card.cx, 1, `${option.name} text centered in entry card`);
      near(option.icon.cx, option.text.cx, 1, `${option.name} icon/text center alignment`);
      assert.ok(option.icon.width > 0 && option.text.width > 0 && option.hit, `${label}: launcher content is visible and clickable`);
      assert.ok(option.card.left >= right.rect.left && option.card.right <= right.rect.right && option.card.bottom <= right.rect.bottom, `${label}: launcher entries fit in the right card`);
    }
    await measureGutter(geometry, label);
    geometryEvidence.push({ label, width: viewport.width, theme: geometry.theme, gap, leftInset: left.rect.left - geometry.leftPane.left, rightInset: viewport.width - right.rect.right, launcherEntries: geometry.options.length });
    return geometry;
  }
  async function dragGutter(label) {
    // Current chat/workspace sizing contract: controller minima, not CSS
    // min-width (the flex pane can render below its controller min when the
    // sidebar leaves less than 420 + 240 + divider pixels). No explicit max is
    // configured; the neighbouring pane's minimum supplies the pairwise max.
    const limits = { chatMin: 420, rightMin: 240, chatMax: null, rightMax: null };
    const budget = geometry => {
      const pair = geometry.split.width - geometry.separator.width;
      const left = geometry.leftPane.width, right = geometry.rightPane.width;
      const deficit = Math.max(0, limits.chatMin + limits.rightMin - pair);
      return { viewport: geometry.viewport.width, sidebarWidth: geometry.viewport.width - geometry.split.width,
        splitWidth: geometry.split.width, dividerWidth: geometry.separator.width, pairWidth: pair,
        leftPane: left, rightPane: right, leftCard: geometry.left.rect.width, rightCard: geometry.right.rect.width,
        ...limits, effectiveRightMax: Math.max(limits.rightMin, pair - limits.chatMin), deficit,
        growLeft: deficit > .5 ? 0 : Math.max(0, right - limits.rightMin),
        growRight: deficit > .5 ? 0 : Math.max(0, left - limits.chatMin) };
    };
    async function probe(geometry, delta, stage) {
      const before = budget(geometry);
      const expectedRight = Math.max(limits.rightMin, Math.min(before.effectiveRightMax, before.rightPane - delta));
      const expectedLeft = before.pairWidth - expectedRight;
      console.log('Workbench drag before:', JSON.stringify({ label, stage, direction: delta > 0 ? 'grow-chat' : 'grow-workspace', delta, before, expectedLeft, expectedRight }));
      const from = { x: Math.round(geometry.separator.cx), y: Math.round((geometry.left.rect.top + geometry.left.rect.bottom) / 2) };
      assert.equal(await read(`!!document.elementFromPoint(${from.x},${from.y})?.closest('[role="separator"]')`), true, `${label}/${stage}: gutter receives native input`);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...from });
      win.webContents.sendInputEvent({ type: 'mouseDown', ...from, button: 'left', clickCount: 1 });
      await until(() => js(`document.body.style.cursor==='col-resize'`), `${label}/${stage}: trusted mousedown starts the real splitter drag`);
      for (const fraction of [.25, .5, .75, 1]) {
        win.webContents.sendInputEvent({ type: 'mouseMove', x: from.x + Math.round(delta * fraction), y: from.y, button: 'left', movementX: Math.round(delta / 4), movementY: 0 });
        await delay(15);
      }
      win.webContents.sendInputEvent({ type: 'mouseUp', x: from.x + delta, y: from.y, button: 'left', clickCount: 1 });
      await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const afterGeometry = await measureLayout(`${label}/${stage}`), after = budget(afterGeometry);
      console.log('Workbench drag after:', JSON.stringify({ label, stage, delta, before, after, expectedLeft, expectedRight }));
      const evidence = JSON.stringify({ delta, before, after, expectedLeft, expectedRight });
      assert.ok(Math.abs(after.rightPane - expectedRight) <= 1, `${label}/${stage}: workspace follows the available budget and clamp; ${evidence}`);
      assert.ok(Math.abs(after.leftPane - expectedLeft) <= 1, `${label}/${stage}: chat receives the complementary width; ${evidence}`);
      const expectedChange = expectedRight - before.rightPane;
      assert.ok(Math.abs((after.rightCard - before.rightCard) - expectedChange) <= 1, `${label}/${stage}: actual content card resizes with its pane; ${evidence}`);
      if (Math.abs(expectedChange) > 12) assert.ok(Math.abs(after.rightCard - before.rightCard) > 12, `${label}/${stage}: a budgeted trusted drag visibly resizes the real card; ${evidence}`);
      else if (Math.abs(expectedChange) <= .5) assert.ok(Math.abs(after.rightCard - before.rightCard) <= 1, `${label}/${stage}: saturated drag stays clamped; ${evidence}`);
      assert.equal(await js(`document.body.style.cursor`), '', `${label}/${stage}: mouseup ends the real splitter drag`);
      return afterGeometry;
    }
    async function movable(geometry, stage) {
      const initial = budget(geometry);
      assert.ok(Math.max(initial.growLeft, initial.growRight) > 12, `${label}/${stage}: the fixture must provide real resizing budget: ${JSON.stringify(initial)}`);
      const direction = initial.growRight >= initial.growLeft ? -1 : 1;
      const available = direction < 0 ? initial.growRight : initial.growLeft;
      let current = await probe(geometry, direction * Math.min(60, Math.floor(available)), `${stage}/resize`);
      // Overshoot the right pane's minimum and then drag farther into the same
      // boundary. Both attempts must clamp exactly, without arbitrary timeouts.
      current = await probe(current, Math.ceil(budget(current).growLeft) + 32, `${stage}/minimum-clamp`);
      assert.ok(Math.abs(budget(current).rightPane - limits.rightMin) <= 1, `${label}: right pane reaches its configured minimum`);
      current = await probe(current, 32, `${stage}/saturated-clamp`);
      const restoreDelta = Math.round(budget(current).rightPane - initial.rightPane);
      if (restoreDelta !== 0) current = await probe(current, restoreDelta, `${stage}/restore-width`);
      return current;
    }
    let current = await measureLayout(label + '/before-drag');
    const initial = budget(current);
    if (initial.deficit > .5) {
      assert.ok(initial.growLeft === 0 && initial.growRight === 0, `${label}: both directions are saturated in the undersized container`);
      assert.ok(Math.abs(initial.rightPane - limits.rightMin) <= 1, `${label}: narrow workspace is clamped at its minimum: ${JSON.stringify(initial)}`);
      current = await probe(current, 32, 'sidebar-open/positive-clamp');
      current = await probe(current, -32, 'sidebar-open/negative-clamp');
      // At exactly 760px the global sidebar is still open. Exercise that real
      // constrained layout, then use its UI toggle to create enough room for a
      // genuine drag at the same viewport width. Restore the user's test-local
      // preference afterwards instead of skipping narrow-window resizing.
      assert.ok(initial.sidebarWidth > 0, `${label}: saturation must be explained by the measured sidebar width`);
      await click(`button('收起侧边栏')`);
      await until(() => read(`!![...document.querySelectorAll('button')].find(el=>visible(el)&&name(el)==='展开侧边栏')`), 'Global sidebar collapses through its UI control');
      await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      current = await movable(await measureLayout(label + '/sidebar-collapsed'), 'sidebar-collapsed');
      await click(`button('展开侧边栏')`);
      await until(() => read(`!![...document.querySelectorAll('button')].find(el=>visible(el)&&name(el)==='收起侧边栏')`), 'Global sidebar restores through its UI control');
      await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      current = await measureLayout(label + '/sidebar-restored');
      assert.ok(Math.abs(budget(current).sidebarWidth - initial.sidebarWidth) <= 1, `${label}: original sidebar width is restored`);
      assert.ok(Math.abs(budget(current).rightPane - limits.rightMin) <= 1, `${label}: restoring the constrained sidebar reapplies the minimum clamp`);
    } else current = await movable(current, 'available-budget');
    await measureLayout(label + '/after-drag');
    const beforeCollapse = await snapshot();
    await click('toggle()');
    await measureCollapsed(label + '/collapsed');
    await click('toggle()');
    await launcher();
    assert.deepEqual((await snapshot()).tabs, beforeCollapse.tabs, `${label}: collapse/re-expand preserves existing tabs without creating extras`);
  }
  async function measureGutter(geometry, label) {
    const result = await read(`(() => {
      const bounds=${q({ left: geometry.left.rect.right, right: geometry.right.rect.left, top: geometry.left.rect.top, bottom: geometry.left.rect.bottom })};
      const separator=one([...document.querySelectorAll('[role="separator"]')].filter(el=>visible(el)&&rect(el).left>=bounds.left-.5&&rect(el).right<=bounds.right+.5), 'inter-card gutter');
      const alpha=color=>{if(color==='transparent')return 0;const m=color.match(/^rgba?[(](.*)[)]$/);return m?Number(m[1].split(',')[3]??1):1;};
      let shell=separator.parentElement;
      while(shell&&alpha(getComputedStyle(shell).backgroundColor)===0)shell=shell.parentElement;
      const shellColor=getComputedStyle(shell).backgroundColor;
      const opacity=el=>{let value=1;for(let parent=el;parent;parent=parent.parentElement)value*=Number(getComputedStyle(parent).opacity);return value;};
      const contrastingPaint=[];
      // Inspect actual rendered boxes in the gap, whatever implementation owns
      // them: separator, a child grip, a scrollbar rail, or a pseudo background.
      for(const el of document.querySelectorAll('*')){
        if(!visible(el)||opacity(el)<=.01)continue;
        const r=rect(el);
        if(r.left<bounds.left-.5||r.right>bounds.right+.5||Math.min(r.bottom,bounds.bottom)-Math.max(r.top,bounds.top)<8)continue;
        for(const pseudo of [null,'::before','::after']){
          const s=getComputedStyle(el,pseudo);
          if(pseudo&&(s.content==='none'||s.content==='normal'||s.display==='none'||Number(s.opacity)<=.01))continue;
          if(alpha(s.backgroundColor)>.01&&s.backgroundColor!==shellColor)contrastingPaint.push({tag:el.tagName,pseudo,background:s.backgroundColor,rect:r});
          if(s.backgroundImage!=='none')contrastingPaint.push({tag:el.tagName,pseudo,backgroundImage:s.backgroundImage});
          if(!pseudo&&s.boxShadow!=='none')contrastingPaint.push({tag:el.tagName,shadow:s.boxShadow});
        }
      }
      const x=(bounds.left+bounds.right)/2;
      const samples=[bounds.top+20,(bounds.top+bounds.bottom)/2,bounds.bottom-20].map(y=>{
        const painted=document.elementsFromPoint(x,y).find(el=>opacity(el)>.01&&alpha(getComputedStyle(el).backgroundColor)>.01);
        return {y,background:painted?getComputedStyle(painted).backgroundColor:null};
      });
      return {shellColor,samples,contrastingPaint};
    })()`);
    assert.deepEqual(result.contrastingPaint, [], `${label}: inter-card gutter has no colored vertical bar, center grip or rail`);
    for (const sample of result.samples) assert.equal(sample.background, result.shellColor, `${label}: gap exposes the outer shell background at y=${sample.y}`);
  }
  async function measureCollapsed(label) {
    await until(() => read(`toggle().getAttribute('aria-expanded')==='false'`), 'Workspace is collapsed for geometry');
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const result = await read(`(() => {
      const editor=one([...document.querySelectorAll('[contenteditable="true"]')].filter(el=>visible(el)&&!el.closest('[role="tabpanel"]')), 'collapsed main chat editor');
      const el=card(editor),r=rect(el),s=getComputedStyle(el);
      let outer=el.parentElement;while(outer&&rect(outer).width<r.width+4)outer=outer.parentElement;
      return {rect:r,leftInset:r.left-rect(outer).left,rightInset:innerWidth-r.right,
        radii:[s.borderTopLeftRadius,s.borderTopRightRadius,s.borderBottomLeftRadius,s.borderBottomRightRadius].map(parseFloat),shadow:s.boxShadow,
        visibleWorkspace:[...document.querySelectorAll('[role="tablist"][aria-label="工作面板"]')].some(visible)};
    })()`);
    assert.equal(result.visibleWorkspace, false, `${label}: right-side content is actually collapsed`);
    assert.ok(result.rightInset >= 6 && result.rightInset <= 10, `${label}: collapsed chat retains about 8px outer right margin, got ${result.rightInset}`);
    assert.ok(Math.abs(result.rightInset - result.leftInset) <= 1, `${label}: collapsed chat has balanced left/right outer margins`);
    for (const radius of result.radii) assert.ok(Math.abs(radius - 12) <= .5, `${label}: collapsed chat keeps all four rounded corners`);
    assertNoShadow(result.shadow, `${label}: collapsed chat card`);
    geometryEvidence.push({ label, collapsed: true, leftInset: result.leftInset, rightInset: result.rightInset });
  }
  async function reloadFixtureDocument(expand = true) {
    const previousTimeOrigin = await js('performance.timeOrigin');
    const loaded = once(win.webContents, 'did-finish-load');
    win.webContents.reload();
    await loaded;
    await ready(expand);
    assert.notEqual(await js('performance.timeOrigin'), previousTimeOrigin, 'Reload creates a genuinely new renderer document before checking stored preferences and titles');
  }
  async function fixtureState() {
    const response = await fetch(origin + '/__fixture/control');
    assert.equal(response.status, 200);
    return response.json();
  }
  async function startFixture() {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ANYWHERE_PRODUCT_DATA_ROOT: profile };
    delete env.NODE_OPTIONS;
    fixture = spawn(process.execPath, [__filename, '--workbench-fixture-server'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const started = new Promise((resolve, reject) => {
      fixture.once('error', reject);
      fixture.once('exit', (code, signal) => reject(new Error(`Fixture exited before ready (${code}/${signal}): ${fixtureLog}`)));
      fixture.stdout.on('data', chunk => {
        fixtureLog += chunk.toString();
        const match = fixtureLog.match(/ENGINE_FIXTURE_URL=(http:\/\/127\.0\.0\.1:\d+)/);
        if (match) resolve(match[1]);
      });
      fixture.stderr.on('data', chunk => { fixtureLog += chunk.toString(); });
    });
    origin = await started;
    assert.ok(!['9001', '9002'].includes(new URL(origin).port), 'Only this round’s random fixture port may be loaded');
  }
  function createTestWindow(attachBrowserHooks = true) {
    const window = new BrowserWindow({ width: 1600, height: 1000, useContentSize: true, show: false, titleBarStyle: 'hiddenInset', webPreferences: { preload: __filename, contextIsolation: true, nodeIntegration: false, sandbox: false, webviewTag: true, backgroundThrottling: false } });
    window.webContents.setWindowOpenHandler(({ url }) => { blockedNetwork.push(`window.open:${url}`); return { action: 'deny' }; });
    const contents = window.webContents, rootId = contents.id;
    const onConsole = ({ level, message, sourceId, lineNumber }) => {
      if (level === 'error' && /Uncaught|TypeError|ReferenceError|浏览器账号同步失败/.test(message)) rendererErrors.push({ stage: runtimeStage, rootId, message, sourceId, lineNumber });
    };
    const onGone = (_event, details) => rendererErrors.push({ stage: runtimeStage, rootId, message: `Renderer gone: ${details.reason}` });
    contents.on('console-message', onConsole);
    contents.on('render-process-gone', onGone);
    contents.once('destroyed', () => { contents.removeListener('console-message', onConsole); contents.removeListener('render-process-gone', onGone); });
    if (attachBrowserHooks && browserManager) installWebviewGuestHooks(window, browserManager);
    return window;
  }
  async function checkTerminalWorkspaceSelector() {
    const selector = `one([...panel().querySelectorAll('ul[aria-label="选择工作目录"],[role="list"][aria-label="选择工作目录"]')].filter(visible), 'terminal project workspace selector')`;
    await until(() => read(`[...panel().querySelectorAll('ul[aria-label="选择工作目录"],[role="list"][aria-label="选择工作目录"]')].some(el=>visible(el)&&[...el.querySelectorAll('button')].filter(visible).length===2)`), 'New terminal directly lists all two fixture-project workspaces');
    const state = await read(`(() => {
      const root=${selector};
      return {rows:[...root.querySelectorAll('button')].filter(visible).map(el=>{const r=rect(el);return {text:el.textContent.trim(),disabled:el.disabled,hit:el.contains(document.elementFromPoint(r.cx,r.cy))};}),
        devicePickers:[...panel().querySelectorAll('[role="combobox"],select')].filter(visible).length,
        legacyCreate:[...panel().querySelectorAll('button')].filter(el=>visible(el)&&name(el)==='新建终端').length,
        legacyEmpty:panel().textContent.includes('还没有打开的终端')};
    })()`);
    assert.equal(state.rows.length, 2, 'Terminal shows the full project directory inventory, not just the main active cwd');
    for (const [device, directory] of [['夹具设备 A', '/fixture-a/workspace-a'], ['夹具设备 B', '/fixture-b/workspace-b']]) {
      const matches = state.rows.filter(row => row.text.includes(device) && row.text.includes(directory));
      assert.equal(matches.length, 1, 'Terminal row identifies its exact project workspace and device: ' + directory);
      assert.equal(matches[0].disabled, false, 'The loaded workspace row is available for direct selection');
      assert.equal(matches[0].hit, true, 'The direct workspace row has a real clickable center');
    }
    assert.equal(state.devicePickers, 0, 'Workbench terminal has no separate device-picker step');
    assert.equal(state.legacyCreate, 0, 'Workbench terminal has no second 新建终端 action');
    assert.equal(state.legacyEmpty, false, 'Workbench terminal directly shows its workspace selector instead of the retired empty state');
    console.log('Terminal coverage: project-workspace selector and outer-tab rename/reload/close only; no terminal row is selected, no /terminals/open request, no real PTY or shell coverage.');
  }
  async function monitorBrowserRuntime(window) {
    const contents = window.webContents, debuggerClient = contents.debugger, rootId = contents.id;
    if (!debuggerClient.isAttached()) debuggerClient.attach('1.3');
    const onMessage = (_event, method, params) => {
      if (method !== 'Runtime.exceptionThrown') return;
      const details = params.exceptionDetails, stage = runtimeStage;
      const error = { stage, rootId, protocol: method, message: details.exception?.description || details.text, url: details.url, lineNumber: details.lineNumber, stack: details.stackTrace, executionContextId: details.executionContextId };
      rendererErrors.push(error);
    };
    debuggerClient.on('message', onMessage);
    contents.once('destroyed', () => debuggerClient.removeListener('message', onMessage));
    await debuggerClient.sendCommand('Runtime.enable');
  }
  function ownedPhysicalGuest(tabId) {
    const intent = browserManager.snapshot().intents.find(item => item.tabId === tabId);
    if (!intent) return null;
    const { webContents, session } = require('electron');
    const partition = session.fromPartition(intent.partition);
    const physical = webContents.getAllWebContents().filter(contents => contents.getType() === 'webview' && !contents.isDestroyed() && contents.session === partition);
    return physical.length === 1 ? { intent, guest: physical[0] } : null;
  }
  async function assertOwnedGuestPage(tabId, url, title, previous) {
    await until(() => {
      const current = ownedPhysicalGuest(tabId);
      return !!current && current.guest.getURL() === url && current.guest.getTitle() === title && !current.guest.isLoading()
        && (!previous || (current.intent.generation > previous.generation && current.intent.partition !== previous.partition && current.guest.id !== previous.webContentsId));
    }, 'Main-owned physical guest attaches and actually loads the observed fixture page');
    const current = ownedPhysicalGuest(tabId);
    assert.ok(current);
    const body = await current.guest.executeJavaScript('document.body.textContent');
    assert.ok(body.includes('Owned guest restore content A'), 'Actual guest body is the owned fixture page, not an initial about:blank placeholder');
    const result = { tabId, guestId: current.intent.guestId, generation: current.intent.generation, partition: current.intent.partition, webContentsId: current.guest.id, url: current.guest.getURL(), title: current.guest.getTitle() };
    if (previous) {
      assert.equal(result.guestId, previous.guestId, 'The opaque logical guest owner remains stable across same-Main reload');
      assert.ok(result.generation > previous.generation, 'Reload advances generation, possibly through multiple retirements');
      assert.notEqual(result.partition, previous.partition, 'Reload uses a fresh in-memory physical partition');
      assert.notEqual(result.webContentsId, previous.webContentsId, 'Reload attaches a fresh physical WebContents');
    }
    console.log('Workbench owned guest page:', JSON.stringify({ stage: runtimeStage, ...result }));
    return result;
  }
  async function checkManualDnsFailure(page, recoveryUrl, recoveryTitle) {
    runtimeStage = 'browser:manual-dns-failure';
    const { tab, ui, physical } = page;
    const address = `panel().querySelector('input[aria-label="浏览器地址"]')`;
    const errorTitle = '无法访问此站点';
    const retry = `one([...panel().querySelectorAll('button')].filter(el=>visible(el)&&name(el)==='重新加载'&&!el.disabled), 'DNS retry button')`;
    const reload = `button('刷新页面')`;
    const failures = [];
    let settledAttempt = 0;
    const onFailedLoad = (_event, code, description, url, isMainFrame) => {
      if (isMainFrame && new URL(url).hostname === dnsHost) failures.push({ code, description, url });
    };
    const onStoppedLoad = () => { settledAttempt = failures.length; };
    physical.on('did-fail-load', onFailedLoad);
    physical.on('did-stop-loading', onStoppedLoad);
    // Capture transient feedback as well as the eventual DOM. A DNS failure should
    // use the inline page without flashing an ElMessage toast or the legacy banner.
    await read(`(() => {
      const current = panel();
      const legacyFeedback = '.el-message, .bp-status';
      window.__dnsLegacyFeedback = [];
      window.__dnsFeedbackObserver = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          const feedback = [...node.querySelectorAll(legacyFeedback)];
          if (node.matches(legacyFeedback)) feedback.unshift(node);
          for (const item of feedback) {
            const toast = item.matches('.el-message');
            if (toast || current.contains(item) || current.contains(record.target)) {
              window.__dnsLegacyFeedback.push({ kind: toast ? 'toast' : 'banner', text: item.textContent.trim() });
            }
          }
        }
      });
      window.__dnsFeedbackObserver.observe(document.body, {subtree:true, childList:true});
    })()`);
    try {
      async function submit(url, label) {
        await replaceInputText(address, url, label);
        await read(`(() => {
          window.__dnsTrustedSubmit = false;
          (${address}).form.addEventListener('submit', event => { window.__dnsTrustedSubmit = event.isTrusted; }, { once: true });
        })()`);
        const debuggerClient = win.webContents.debugger;
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
        await debuggerClient.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
        await until(() => js('window.__dnsTrustedSubmit'), `${label}: trusted Enter submits the browser form`);
      }
      async function assertFailure(attempt) {
        await until(() => failures.length >= attempt, `Chromium reports DNS failure for attempt ${attempt}`);
        assert.deepEqual(failures, Array.from({ length: attempt }, () => ({
          code: -105, description: 'ERR_NAME_NOT_RESOLVED', url: dnsUrl,
        })), 'Every user action makes one native main-frame request for the exact failed URL');
        await until(() => read(`name(selected())===${q(errorTitle)} && (${address}).value===${q(dnsUrl)}
          && [...panel().querySelectorAll('h2')].some(el=>visible(el)&&name(el)===${q(errorTitle)})
          && [...panel().querySelectorAll('button')].some(el=>visible(el)&&name(el)==='重新加载'&&!el.disabled)`), 'The inline DNS page and localized title are visible and ready to retry');
        const state = await read(`(() => {
          const status=one([...panel().querySelectorAll('[role="status"]')].filter(visible), 'inline DNS status');
          const view=one([...document.querySelectorAll('webview')].filter(el=>el.getWebContentsId()===${physical.id}), 'same mounted native guest');
          return {tabId:selected().id, text:status.textContent, guestHidden:view.inert&&!visible(view),
            legacyFeedback:window.__dnsLegacyFeedback,
            banner:[...panel().querySelectorAll('.bp-status')].some(visible), toast:[...document.querySelectorAll('.el-message')].some(visible)};
        })()`);
        assert.equal(state.tabId, ui.id, 'The DNS failure retitles the selected tab without replacing it');
        assert.match(state.text, /site-not-found\.invalid/);
        assert.match(state.text, /ERR_NAME_NOT_RESOLVED/);
        assert.doesNotMatch(state.text, /missing\?|fixture=|private|fragment/, 'The error page renders only the hostname from the failed URL');
        assert.equal(state.guestHidden, true, 'The same native webview remains mounted and inert');
        assert.equal(state.banner, false, 'The legacy warning banner is hidden');
        assert.equal(state.toast, false, 'The DNS failure has no toast');
        assert.deepEqual(state.legacyFeedback, [], 'The legacy banner and toast never flash during the DNS failure');
      }
      async function waitForHostInput(attempt) {
        await until(() => settledAttempt === attempt && !physical.isLoading(), `Native DNS attempt ${attempt} finished loading`);
        // The workbench window is intentionally hidden. Verify focus in its
        // Chromium document, then let click() prove delivery to the host control.
        const host = win.webContents;
        host.focus();
        await host.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
        await until(() => js("document.hasFocus() && document.activeElement?.tagName !== 'WEBVIEW'"),
          `Native DNS attempt ${attempt} retry input belongs to the host renderer`);
      }
      await submit(dnsUrl, 'manual DNS failure address');
      await assertFailure(1);
      await waitForHostInput(1);
      await click(retry);
      await assertFailure(2);
      await waitForHostInput(2);
      await click(reload);
      await assertFailure(3);
      await waitForHostInput(3);

      await submit(recoveryUrl, 'manual DNS recovery address');
      const restored = await assertOwnedGuestPage(tab.tabId, recoveryUrl, recoveryTitle);
      assert.equal(restored.webContentsId, physical.id, 'Recovery reuses the same physical guest');
      await until(() => read(`selected().id===${q(ui.id)} && name(selected())===${q(recoveryTitle)}
        && (${address}).value===${q(recoveryUrl)} && !panel().textContent.includes('ERR_NAME_NOT_RESOLVED')
        && [...document.querySelectorAll('webview')].some(el=>visible(el)&&el.getWebContentsId()===${physical.id})`), 'Successful address submission restores the document title, address and visible guest in the same tab');
      assert.equal(failures.length, 3, 'Recovering to a new address does not queue another DNS retry');
      assert.deepEqual(await js('window.__dnsLegacyFeedback'), [], 'The full DNS retry and recovery flow has no legacy banner or toast');
      console.log('PASS manual DNS navigation: native ERR_NAME_NOT_RESOLVED, localized inline UI and title, both retry controls, same-guest recovery');
    } finally {
      physical.removeListener('did-fail-load', onFailedLoad);
      physical.removeListener('did-stop-loading', onStoppedLoad);
      await js('window.__dnsFeedbackObserver.disconnect()');
    }
  }
  async function checkMarkdownBrowserLinks() {
    runtimeStage = 'browser:markdown-zero-collapsed';
    await monitorBrowserRuntime(win);
    await assertUnopenedWorkbench('markdown-before-click');
    assert.deepEqual(browserManager.listTabs(fixtureSessionId), [], 'Markdown starts without any Main browser page');
    const guestUrl = origin + '/native-browser-a', guestTitle = 'Workbench browser fixture A';
    const link = label => `one([...document.querySelectorAll('.markdown-body a[href]')].filter(el=>el.textContent.trim()===${q(label)}&&el.href===${q(guestUrl)}), 'real Markdown answer link')`;
    async function openLink(label, before) {
      const oldTabs = browserManager.listTabs(fixtureSessionId);
      await until(() => read(`!![...document.querySelectorAll('.markdown-body a[href]')].find(el=>el.textContent.trim()===${q(label)}&&el.href===${q(guestUrl)})`), 'Production MarkdownRenderer renders the fixture answer link');
      await read(`(${link(label)}).scrollIntoView({block:'center'})`);
      // This trusted DOM click is the only open action. In particular, there is
      // no tabNew/createTab, bus emit, address entry or guestNavigate in this path.
      await click(link(label));
      await until(() => browserManager.listTabs(fixtureSessionId).length === oldTabs.length + 1, `${label}: Markdown creates exactly one real Main page`);
      const live = browserManager.listTabs(fixtureSessionId);
      const created = live.filter(tab => !oldTabs.some(old => old.tabId === tab.tabId));
      assert.equal(created.length, 1, 'One Markdown click adds one logical page without duplicate placeholders');
      const tab = created[0];
      assert.equal(tab.sessionId, fixtureSessionId, 'The tab belongs to the product session, including pages with opaque guest keys');
      assert.equal(browserManager.resolveTab(fixtureSessionId, tab.tabId), tab.guestId, 'Main resolves this exact tab under its product session');
      const observed = await assertOwnedGuestPage(tab.tabId, guestUrl, guestTitle);
      await until(() => browserManager.listTabs(fixtureSessionId).some(item => item.tabId === tab.tabId && item.url === guestUrl && item.title === guestTitle), 'Main projects the actual loaded URL and title for this exact Markdown page');
      const physical = ownedPhysicalGuest(tab.tabId);
      assert.equal(physical.intent.productSessionId, fixtureSessionId, 'Main intent retains the product owner instead of treating guestId as the owner');
      assert.equal(physical.intent.sessionId, tab.guestId, 'The physical intent targets this page’s guest key');
      assert.equal(physical.intent.tabId, tab.tabId);
      assert.equal(physical.intent.scopeId, browserManager.scope().scopeId);
      assert.deepEqual(await physical.guest.executeJavaScript(`({url:location.href,title:document.title,heading:document.querySelector('#owned-guest-content')?.textContent})`), {
        url: guestUrl, title: guestTitle, heading: 'Owned guest restore content A',
      }, 'The actual guest DOM, URL and title come from the fixture document, never about:blank');
      await until(async () => {
        const state = await snapshot();
        return state.expanded === 'true' && state.tabs.length === before.length + 1 && state.tabs.find(item => item.selected)?.title === guestTitle;
      }, `${label}: successful creation expands and selects the new browser UI`);
      const state = await snapshot(), selected = state.tabs.find(item => item.selected);
      assert.deepEqual(state.tabs.filter(item => item.id !== selected.id).map(({ id, title }) => ({ id, title })), before.map(({ id, title }) => ({ id, title })), 'Every previous browser/resource tab retains its identity, title and order');
      await until(async () => (await persistedWorkbench()).browserLayout?.some(item => item.tabId === tab.tabId), 'The exact live browser tab has persisted UI metadata');
      const layout = (await persistedWorkbench()).browserLayout.find(item => item.tabId === tab.tabId);
      assert.ok(selected.id.endsWith('-tab-' + layout.id), 'The selected ARIA tab is the UI record of the exact newly created Main tab');
      await until(() => read(`(() => {
        const current=panel(),views=[...document.querySelectorAll('webview')].filter(visible);
        return current.id===${q(selected.controls)}&&current.getAttribute('aria-labelledby')===${q(selected.id)}
          &&current.querySelector('input[aria-label="浏览器地址"]')?.value===${q(guestUrl)}
          &&views.length===1&&views[0].getAttribute('aria-hidden')==='false'
          &&views[0].getAttribute('partition')===${q(observed.partition)}&&views[0].getWebContentsId()===${observed.webContentsId};
      })()`), 'The exact selected tab exposes the loaded physical guest, rather than a blank or hidden browser surface');
      assert.deepEqual(browserManager.listTabs(fixtureSessionId).map(item => item.tabId), [...oldTabs.map(item => item.tabId), tab.tabId], 'Guest load/state events do not create extra logical pages');
      console.log('Workbench Markdown link:', JSON.stringify({ stage: runtimeStage, productSessionId: fixtureSessionId, tabId: tab.tabId, guestId: tab.guestId, uiTabId: selected.id, ...observed }));
      return { tab, ui: selected, physical: physical.guest };
    }
    const first = await openLink('Markdown 从收起打开网页', []);
    assert.equal((await snapshot()).tabs.length, 1, 'Opening from zero pages does not leave a New tab behind');
    await checkManualDnsFailure(first, guestUrl, guestTitle);
    await addNew();
    await category('子智能体');
    const beforeMultiple = (await snapshot()).tabs;
    runtimeStage = 'browser:markdown-multiple-pages';
    const second = await openLink('Markdown 在多页中打开网页', beforeMultiple);
    assert.notEqual(second.tab.tabId, first.tab.tabId, 'A repeated URL opens an independent page');
    assert.notEqual(second.tab.guestId, first.tab.guestId, 'Multiple browser pages have distinct guest ownership keys');
    assert.notEqual(second.tab.guestId, fixtureSessionId, 'This path exercises closing an opaque guest under the product session');
    assert.equal((await snapshot()).tabs.filter(item => item.title === guestTitle).length, 2, 'Both identically titled pages project once each');
    runtimeStage = 'browser:markdown-close-opaque-page';
    await closeSelected();
    await until(() => second.physical.isDestroyed() && !browserManager.snapshot().intents.some(item => item.tabId === second.tab.tabId), 'UI close retires the second physical guest and its Main intent');
    assert.deepEqual(browserManager.listTabs(fixtureSessionId).map(item => item.tabId), [first.tab.tabId], 'Closing the opaque guest succeeds under the product session and preserves the first page');
    assert.deepEqual((await snapshot()).tabs.map(({ id, title }) => ({ id, title })), beforeMultiple.map(({ id, title }) => ({ id, title })), 'Closing a same-title page removes exactly its own UI tab');
    runtimeStage = 'browser:markdown-select-other-resource';
    const singleton = beforeMultiple.find(item => item.id !== first.ui.id);
    await click(`document.getElementById(${q(singleton.id)})`);
    await closeSelected();
    await until(() => read(`selected().id===${q(first.ui.id)}`), 'The original browser is selected after closing the other resource');
    runtimeStage = 'browser:markdown-restore-first-page';
    await assertOwnedGuestPage(first.tab.tabId, guestUrl, guestTitle);
    runtimeStage = 'browser:markdown-last-close';
    await closeSelected();
    await until(() => first.physical.isDestroyed() && browserManager.listTabs(fixtureSessionId).length === 0 && browserManager.snapshot().intents.length === 0, 'Last UI close releases all Markdown-created logical and physical pages');
    await assertUnopenedWorkbench('markdown-last-close');
    assert.deepEqual((await persistedWorkbench()).browserLayout ?? [], [], 'Closing all Markdown browser pages leaves no persisted stale or uncloseable browser locator');
    runtimeStage = 'workbench-ui';
  }
  async function checkBrowserLayoutRestore() {
    runtimeStage = 'browser:create-live';
    await addNew();
    await category('浏览器');
    await until(() => read(`!!panel().querySelector('input[aria-label="浏览器地址"]')`), 'The real BrowserPanel mounts its own address field after Main projection');
    assert.equal(await read(`!!panel().querySelector('input[aria-label="浏览器地址"]')`), true, 'BrowserPanel retains its own address field; only New tab is card-only');
    const live = browserManager.listTabs('local-history');
    assert.equal(live.length, 1, 'Browser launcher creates one real Main-owned logical page');
    const guestUrl = origin + '/native-browser-a', guestTitle = 'Workbench browser fixture A';
    await until(() => read(`[...document.querySelectorAll('webview')].some(el=>el.getAttribute('aria-hidden')==='false'&&el.getBoundingClientRect().width>1)`), 'The existing native guest is attached and revealed before navigation');
    await replaceInputText(`panel().querySelector('input[aria-label="浏览器地址"]')`, guestUrl, 'browser fixture address');
    const navigationIntent = browserManager.snapshot().intents.find(item => item.tabId === live[0].tabId);
    assert.ok(navigationIntent);
    await js(`window.anywhereDesktop.browser.guestNavigate(${q(navigationIntent.sessionId)},${navigationIntent.generation},${q(guestUrl)})`);
    await until(() => browserManager.listTabs('local-history').some(tab => tab.tabId === live[0].tabId && tab.url === guestUrl && tab.title === guestTitle), 'Production Main observes URL and title after genuine scoped bridge navigation');
    const observed = await assertOwnedGuestPage(live[0].tabId, guestUrl, guestTitle);
    await renameTab('保留浏览器视图', true);
    const state = await snapshot();
    runtimeStage = 'browser:same-main-renderer-reload';
    await reorderOuterTabs(state.tabs.findIndex(item => item.selected), 0, 'browser custom-title/order');
    assert.deepEqual(browserManager.listTabs('local-history').map(item => item.tabId), live.map(item => item.tabId), 'A renderer reload recovers the same live Main-owned tab IDs without creating pages');
    assert.equal(await read('name(selected())'), '保留浏览器视图', 'Browser custom title and active selection survive true renderer reload');
    await assertOwnedGuestPage(live[0].tabId, guestUrl, guestTitle, observed);
    runtimeStage = 'browser:normal-close-after-reload';
    await closeSelected();
    assert.equal(browserManager.listTabs('local-history').length, 0, 'Closing the UI tab closes its actual Main-owned page');
    await launcher();
    runtimeStage = 'browser:normal-last-close';
    await category('浏览器');
    await until(() => {
      const tabs = browserManager.listTabs('local-history');
      if (tabs.length !== 1) return false;
      const physical = ownedPhysicalGuest(tabs[0].tabId);
      return !!physical && !physical.guest.isLoading() && physical.guest.getURL() === 'about:blank';
    }, 'The last native Browser webview attaches before its close-control click');
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await closeSelected();
    assert.equal(browserManager.listTabs('local-history').length, 0, 'Closing the last browser tab also closes Main’s page and collapses the right side');
    await reopen();
    runtimeStage = 'browser:prepare-old-application';
    await category('浏览器');
    await renameTab('旧应用浏览器视图', false);
    const stale = browserManager.listTabs('local-history');
    assert.equal(stale.length, 1);
    await until(() => !!ownedPhysicalGuest(stale[0].tabId), 'Old application owns a real physical guest before shutdown');
    assert.ok(JSON.stringify(await persistedWorkbench()).includes(stale[0].tabId), 'The old application’s actual browser UI locator was really persisted');
    // End the entire old window/renderer lifetime before introducing the new
    // manager. Each manager keeps its own immutable window getter, so old
    // callbacks can never target the next application's renderer.
    const previousScope = browserManager.scope().scopeId, oldWindow = win, oldManager = browserManager;
    runtimeStage = 'browser:fresh-main:destroy-old-window';
    oldWindow.destroy();
    assert.equal(oldWindow.isDestroyed(), true, 'The old renderer/window is completely destroyed before fresh Main starts');
    await oldManager.destroyAll();
    runtimeStage = 'browser:fresh-main:new-window';
    win = createTestWindow(false);
    const freshWindow = win;
    browserManager = new BrowserGuestManager(() => freshWindow);
    installWebviewGuestHooks(win, browserManager);
    assert.notEqual(browserManager.scope().scopeId, previousScope);
    await win.loadURL(origin + '/#/chat/local-history');
    await monitorBrowserRuntime(win);
    await ready();
    await launcher();
    assert.equal(browserManager.listTabs('local-history').length, 0, 'Old application UI locators never manufacture live browser pages');
    assert.equal((await snapshot()).tabs.some(item => item.title === '旧应用浏览器视图'), false, 'An unavailable old application tab is not projected as a live page');
    runtimeStage = 'final-receipts';
  }
  async function cleanup() {
    const errors = [];
    if (win && !win.isDestroyed()) {
      try { if (browserManager) await browserManager.setUserScope(win.webContents, null); }
      catch (error) { errors.push(error); }
      finally { if (!win.isDestroyed()) win.destroy(); }
    }
    try {
      if (fixture?.pid && fixture.exitCode === null && fixture.signalCode === null) {
        const exited = once(fixture, 'exit');
        fixture.kill('SIGTERM');
        let timer;
        await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => { fixture.kill('SIGKILL'); resolve(); }, 1200); })]);
        clearTimeout(timer);
        if (fixture.exitCode === null && fixture.signalCode === null) await exited;
      }
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Isolated window/guest/fixture cleanup failed');
  }
  async function run() {
    assert.ok(fs.existsSync(path.resolve(__dirname, '../../frontend/dist/index.html')), 'Parent must build frontend/dist before running this regression');
    await startFixture();
    await app.whenReady();
    assert.equal(app.getPath('userData'), profile);
    assert.equal(app.getPath('sessionData'), profile);
    win = createTestWindow();
    const initialWindow = win;
    browserManager = new BrowserGuestManager(() => initialWindow);
    // Keep production IPC handlers while allowing the lifetime-boundary check
    // to replace their Main authority with a genuinely fresh manager instance.
    setupBrowserIpc(new Proxy({}, { get(_target, key) {
      const value = browserManager[key];
      if (key === 'snapshot') return (...args) => {
        try { return value.apply(browserManager, args); }
        catch (error) { mainErrors.push({ operation: 'snapshot', message: error.message, stack: error.stack }); throw error; }
      };
      return typeof value === 'function' ? value.bind(browserManager) : value;
    } }), () => win);
    installWebviewGuestHooks(win, browserManager);
    await win.loadURL(origin + '/#/chat/local-history');
    await assertUnopenedWorkbench('fresh-session');
    await reloadFixtureDocument(false);
    await assertUnopenedWorkbench('fresh-session-after-reload');
    await checkMarkdownBrowserLinks();
    await ready();
    await launcher();
    assert.equal((await snapshot()).tabs.length, 1, 'Explicit expansion of an empty board creates one real New tab');
    let lightPrimary;
    for (const theme of ['light', 'dark']) {
      runtimeStage = `layout:${theme}:reload`;
      await js(`localStorage.setItem('anywhere.theme',${q(theme)})`);
      await reloadFixtureDocument();
      await launcher();
      assert.equal(await js(`document.documentElement.classList.contains('dark')`), theme === 'dark', 'Theme preference is applied by the real app on reload');
      for (const width of [1600, 760]) {
        win.setContentSize(width, 1000);
        await until(() => js(`innerWidth===${width}`), `${width}px viewport`);
        await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        const geometry = await measureLayout(`${theme}/${width}`);
        if (theme === 'light') lightPrimary = geometry.primary;
        else assert.notEqual(geometry.primary, lightPrimary, 'Dark/light cards resolve distinct real theme colors');
        await dragGutter(`${theme}/${width}`);
      }
    }
    win.setContentSize(1600, 1000);
    await until(() => js('innerWidth===1600'), 'wide interaction viewport');
    await prepareWideWorkbench();
    await addNew();
    runtimeStage = 'file-viewer:first-viewer';
    await createFileViewerAt('夹具设备 A', '/fixture-a/workspace-a');
    await checkTreeCollapse('files/zero-files', true);
    await checkAutomaticTreeCollapse('files/zero-files');
    await openInnerFile('alpha.txt');
    await openInnerFile('beta.txt');
    assert.equal((await fileViewerSnapshot()).files.length, 2, 'One outer FileViewer owns both original nested FileTabs');
    assert.equal(await read('name(selected())'), '文件查看', 'Outer file viewer title never becomes the active filename');
    await checkTreeCollapse('files/two-inner-files');
    await checkAutomaticTreeCollapse('files/two-inner-files');
    const renamedId = await renameTab('回归文件视图', false);
    assert.equal(await renameTab('持久文件视图', true), renamedId, 'F2 and double click rename the same resource');
    await reloadFixtureDocument();
    await until(() => read(`fileRegion('文件内容').textContent.includes('beta.txt fixture content')`), 'First viewer restores its actual active file');
    assert.equal(await read('name(selected())'), '持久文件视图', 'Custom file title survives a document reload');
    assert.equal((await persistedFiles()).find(file => file.customTitle === '持久文件视图').id, renamedId, 'Persisted resource identity survives reload');
    const firstViewer = await fileViewerSnapshot();
    await chooseMainWorkspace('夹具位置 B');
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const afterMainSwitch = await fileViewerSnapshot();
    assert.equal(afterMainSwitch.treeText, firstViewer.treeText, 'FileViewer device/root never follows the main conversation work position');
    assert.deepEqual(afterMainSwitch.files, firstViewer.files, 'Changing the left work position does not replace inner files');
    assert.equal(afterMainSwitch.editor, firstViewer.editor, 'The independently browsed document stays selected');
    await addNew();
    await createFileViewerAt('夹具设备 B', '/fixture-b/workspace-b');
    await openInnerFile('alpha.txt');
    await renameTab('第二文件视图', true);
    await click('treeToggle()');
    await until(() => read(`treeToggle().getAttribute('aria-expanded')==='false'`), 'Second viewer stores its own collapsed tree state');
    const secondViewer = await fileViewerSnapshot();
    assert.equal(secondViewer.files.length, 1, 'Second viewer has its own independent inner-file set');
    assert.ok(secondViewer.editor.includes('fixture-device-b:alpha.txt'), 'Second viewer reads bytes from its own synthetic device');
    await click(`one(tabs().filter(el=>name(el)==='持久文件视图'), 'first outer FileViewer')`);
    await until(() => read(`fileRegion('文件内容').textContent.includes('beta.txt fixture content')`), 'Return to the first actual inner document');
    const firstAgain = await fileViewerSnapshot();
    assert.equal(firstAgain.treeExpanded, true, 'Collapsing viewer two does not collapse viewer one');
    assert.ok(Math.abs(firstAgain.treeWidth - firstViewer.treeWidth) <= 1, 'Each viewer keeps its own stored tree width');
    assert.deepEqual(firstAgain.files, firstViewer.files, 'Each viewer keeps independent inner tabs and order');
    assert.equal(firstAgain.editor, firstViewer.editor, 'Each viewer keeps its own active inner document');
    await click(`one(tabs().filter(el=>name(el)==='第二文件视图'), 'second outer FileViewer')`);
    await reloadFixtureDocument();
    await measureFileViewer('files/second-viewer-reload', false);
    await until(() => read(`fileRegion('文件内容').textContent.includes('fixture-device-b:alpha.txt')`), 'Second viewer restores its own active device/file after true reload');
    assert.deepEqual((await fileViewerSnapshot()).files, secondViewer.files);
    assert.equal((await persistedFiles()).length, 2, 'The board has two FileViewers rather than one outer tab per file');
    await reorderOuterTabs(2, 0, 'files/new-tab outer ordering');
    await click(`one(tabs().filter(el=>name(el)==='新标签页'), 'existing blank outer tab')`);
    await renameTab('自定义新标签页', false);
    await reloadFixtureDocument();
    assert.equal(await read('name(selected())'), '自定义新标签页');
    await launcher('自定义新标签页');
    runtimeStage = 'workbench:session-storage';
    await checkSessionStorageIsolation();
    for (const title of ['子智能体', '后台进程']) {
      await addNew(); await category(title);
      const before = await snapshot(), singletonId = before.tabs.find(tab => tab.selected).id;
      await addNew(); await category(title);
      const after = await snapshot();
      assert.equal(after.tabs.length, before.tabs.length);
      assert.equal(after.tabs.find(tab => tab.selected).id, singletonId);
      await renameTab(`自定义${title}`, true);
      await reloadFixtureDocument();
      assert.equal(await read('name(selected())'), `自定义${title}`, 'Singleton custom titles persist like other outer tabs');
    }
    assert.equal(await read(`tabs().every(el=>{const row=el.closest('[draggable="true"]');return !!row&&list().contains(row)})`), true, 'Every currently open outer tab exposes drag ordering');
    runtimeStage = 'workbench:close-all';
    while ((await snapshot()).tabs.length > 1) await closeSelected();
    await closeSelected();
    await reopen();
    runtimeStage = 'workbench:category-lifecycles';
    for (const [title, expected] of [['文件', '文件查看'], ['子智能体', '子智能体'], ['后台进程', '后台进程'], ['终端', '终端'], [null, '新标签页']]) {
      if (title) await category(title, expected);
      if (title === '文件') await measureFileViewer('files/empty-viewer-category');
      if (title === '终端') {
        await checkTerminalWorkspaceSelector();
        await renameTab('自定义终端', true);
        await reloadFixtureDocument();
        assert.equal(await read('name(selected())'), '自定义终端');
        await checkTerminalWorkspaceSelector();
      }
      await closeSelected(); await reopen();
    }
    runtimeStage = 'workbench:close-menus';
    await checkTabCloseMenus();
    await checkBrowserLayoutRestore();
    const state = await fixtureState();
    const extensionResponse = await fetch(origin + '/__workbench-fixture');
    assert.equal(extensionResponse.status, 200);
    const { extensionRequests } = await extensionResponse.json();
    const requests = [...state.requests, ...extensionRequests];
    if (state.unexpected.length) console.error('Unhandled fixture request details:', JSON.stringify(requests.filter(request => state.unexpected.some(unexpected => unexpected.path === request.path && unexpected.method === request.method))));
    assert.deepEqual(state.unexpected, [], 'Every product API must be handled by this isolated fixture');
    assert.ok(requests.some(request => request.path === '/api/sessions/timeline/read' && request.body.session_id === 'local-history'), 'Real bound fixture session timeline was loaded');
    assert.ok(requests.some(request => request.path === '/api/sessions/processes'), 'Process resource uses the actual fixture API');
    assert.deepEqual(requests.filter(request => request.path.startsWith('/api/terminals/') && request.path !== '/api/terminals/list'), [], 'This workbench entry never creates, observes, resizes, writes to or closes a PTY; terminal rendering/PTY coverage belongs to its separate native entry');
    for (const deviceId of ['fixture-device-a', 'fixture-device-b']) assert.ok(requests.some(request => request.path === '/api/files/read' && request.body.location?.deviceId === deviceId), 'Independent viewers issue actual read requests to ' + deviceId);
    const readOnlyFilePaths = new Set(['/api/files/list', '/api/files/batch-list', '/api/files/browser-roots', '/api/files/stat', '/api/files/read', '/api/files/get']);
    assert.deepEqual(requests.filter(request => request.path.startsWith('/api/files') && !readOnlyFilePaths.has(request.path)), [], 'UI title, order, tree and position changes never rename or mutate synthetic disk files');
    assert.deepEqual(blockedNetwork, [], 'No request may escape the random fixture origin');
    assert.deepEqual(rendererErrors, [], 'The real renderer must not raise runtime errors');
    assert.deepEqual(mainErrors, [], 'The production Main snapshot must not throw while real guest objects are reloading or retiring');
    console.log('Workbench layout geometry:', JSON.stringify(geometryEvidence));
    console.log('PASS workbench Electron: isolated built frontend; real session-bound Markdown clicks from zero/collapsed and multiple pages load owned guest DOM/URL/title, select the exact tab and close duplicate-title opaque guests through UI to final collapse; New tabs/launcher; independent FileViewers with nested files and tree/content cards; manual/drag tree collapse and moved accessible button; per-viewer file/width/collapse restore; all-kind UI rename and persisted drag order; Main-owned browser reload recovery without stale-page manufacture; singleton/last-tab behavior; preserved 1600/760px light/dark card/gap/shadow/centering and trusted resize matrix');
  }
  let watchdog;
  (async () => {
    let code = 0;
    try {
      // Leave time for owned fixture cleanup before the outer runner terminates.
      await Promise.race([run(), new Promise((_resolve, reject) => { watchdog = setTimeout(() => reject(new Error('Workbench runtime regression exceeded its cleanup deadline')), process.platform === 'win32' ? 300_000 : 38_000); })]);
    } catch (error) {
      code = 1;
      console.error(error.stack || error);
      console.error('Last runtime stage:', runtimeStage);
      console.error('Completed geometry checks:', JSON.stringify({
        count: geometryEvidence.length,
        matrices: [...new Set(geometryEvidence.filter(entry => !entry.collapsed && typeof entry.width === 'number').map(entry => `${entry.theme}/${entry.width}`))],
        collapsed: geometryEvidence.filter(entry => entry.collapsed),
      }));
      if (win && !win.isDestroyed()) {
        try { console.error('Runtime DOM diagnostic:', await js(`JSON.stringify({url:location.href,text:document.body.innerText.slice(0,3500),tabs:[...document.querySelectorAll('[role="tab"]')].map(el=>({id:el.id,text:el.textContent,selected:el.getAttribute('aria-selected')}))})`)); } catch (diagnosticError) { console.error(diagnosticError.message); }
      }
      if (fixtureLog) console.error('Fixture log:', fixtureLog);
    } finally {
      clearTimeout(watchdog);
      try { await cleanup(); } catch (error) { code = 1; console.error('Fixture cleanup failed:', error); }
      app.exit(code);
    }
  })();
}
