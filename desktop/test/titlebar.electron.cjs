// Production frontend in a real Electron window; all APIs and bridge effects are isolated.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const profile = process.env.ANYWHERE_TEST_PROFILE;
assert.ok(profile && path.basename(profile).startsWith('anywhere-electron-e2e-'));
app.setName('anywhere-titlebar-test');
for (const key of ['userData', 'sessionData']) app.setPath(key, profile);
app.setPath('cache', path.join(profile, 'cache'));
for (const flag of ['use-mock-keychain', 'disable-background-networking', 'disable-component-update', 'disable-gpu']) app.commandLine.appendSwitch(flag);
const frontend = path.resolve(__dirname, '../../frontend/dist');
const { initial } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../frontend/tests/fixtures/timeline-sse-mix.json'), 'utf8'));
let server, win, maximizes = 0, loginMode = false;
const windows = [];
app.on('window-all-closed', () => {});
const { ipcMain } = require('electron');
let titlebarPalette = null;
const openedMenus = [];
ipcMain.on('titlebar-test:palette', (_event, color, symbolColor) => { titlebarPalette = { color, symbolColor }; });
ipcMain.on('titlebar-test:menu', (_event, menu) => { openedMenus.push(menu); });
ipcMain.on('titlebar-test:maximize', () => maximizes++);

async function until(check, label) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out: ${label}`);
}
async function js(source) {
  try { return await win.webContents.executeJavaScript(source); }
  catch (error) { throw new Error("Titlebar fixture renderer evaluation failed", { cause: error }); }
}
// Click a control through real input. The host window is hidden, and input sent to a hidden window whose layout
// changed since its last painted frame is dropped by Chromium: the DOM already reports the new rectangles while the
// compositor still has the old frame. Paint once (still hidden) before each attempt, and when the caller names the
// observable effect, keep re-reading the control and clicking until that effect is seen. A control that really does
// not respond still fails, by the caller's own deadline.
async function click(selector, effect) {
  let point;
  const locate = async () => { point = await js(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({block:"nearest",inline:"center",behavior:"instant"}); const r=el.getBoundingClientRect(); const x=Math.round(r.x+r.width/2), y=Math.round(r.y+r.height/2); const hit=document.elementFromPoint(x,y); return { x, y, hit:el.contains(hit), target:hit?.outerHTML.slice(0,300) }; })()`); return point.hit; };
  await until(locate, "clickable target: " + selector);
  assert.equal(point.hit, true, `${selector}: center must hit the intended control, got ${point.target}`);
  if (!effect) return press();
  await until(async () => { if (await effect()) return true; await locate(); await press(); return effect(); }, `${selector}: click takes effect`);
  async function press() {
    await win.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true });
    win.webContents.focus();
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x:point.x, y:point.y, button: 'left', clickCount: 1 });
  }
}
// Click until the page shows the expected effect, so one dropped click does not fail the scenario.
async function clickUntil(selector, effect, label) {
  if (await effect()) return;
  await click(selector, effect);
  assert.ok(await effect(), `Timed out: ${label}`);
}
const showing = source => async () => js(source);
async function assertWorkspaceDragClearance(label) {
  // The workspace toggle and the titlebar are separate components: the toggle can be in the DOM one frame before the
  // band has shrunk to make room for it. Wait for the product to finish that step (it never does on a real overlap, so
  // this wait fails rather than passes when the band does keep covering the control), then assert what the user gets.
  const bandClearOfToggle = () => js(`(() => { const b = document.querySelector('[data-testid="desktop-titlebar"]').getBoundingClientRect(), t = document.querySelector('.workspace-fixed-toggle').getBoundingClientRect();
    return b.right <= t.left || b.bottom <= t.top || b.left >= t.right || t.bottom <= b.top; })()`);
  await until(bandClearOfToggle, `${label}: titlebar makes room for the workspace toggle`);
  const result = await js(`(() => {
    const toggle = document.querySelector('.workspace-fixed-toggle');
    const button = toggle.getBoundingClientRect();
    const band = document.querySelector('[data-testid="desktop-titlebar"]').getBoundingClientRect();
    const overlaps = [...document.querySelectorAll('.desktop-titlebar,.anywhere-drag-region,.settings-sidenav')]
      .filter(el => getComputedStyle(el).webkitAppRegion === 'drag')
      .flatMap(el => {
        const rect = el.getBoundingClientRect();
        const width = Math.min(rect.right, button.right) - Math.max(rect.left, button.left);
        const height = Math.min(rect.bottom, button.bottom) - Math.max(rect.top, button.top);
        return width > 0.5 && height > 0.5 ? [{ className: el.className, width, height }] : [];
      });
    return { overlaps, bandRight: band.right, bandBottom: band.bottom, buttonLeft: button.left, buttonTop: button.top,
      hit: toggle.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)) };
  })()`);
  assert.deepEqual(result.overlaps, [], `${label}: native drag rectangles must not overlap the workspace toggle`);
  assert.ok(result.bandRight <= result.buttonLeft || result.bandBottom <= result.buttonTop, `${label}: global drag strip ends before the action`);
  assert.equal(result.hit, true, `${label}: renderer hit target is the toggle`);
}
async function run() {
  await app.whenReady();
  const { isSessionCatalogRequest, sessionCatalogFixtureResponse } = await import('../../frontend/tests/fixtures/sessionCatalog.mjs');
  const { observationOpening } = await import('../../frontend/tests/fixtures/sessionObservation.mjs');
  const preload = path.join(profile, 'titlebar-preload.cjs');
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');
const platform=process.argv.find(v=>v.startsWith('--titlebar-platform=')).split('=')[1];
if(platform!=='web')contextBridge.exposeInMainWorld('anywhereDesktop',{
platform,getFullscreen:async()=>false,onFullscreenChanged(){},onNotifyClicked(){},
getWindowsSandboxAccount:async()=>({state:localStorage.getItem('simulate-unconfigured-sandbox')?'unprovisioned':'ready',account:'aw-sbx-deadbeef12345',verified:false}),
setupWindowsSandboxAccount:async()=>({state:'ready',account:'aw-sbx-deadbeef12345',verified:true}),
setNativeTheme(){},setTitleBarOverlayColors(color,symbolColor){ipcRenderer.send('titlebar-test:palette',color,symbolColor)},showApplicationMenu(menu){ipcRenderer.send('titlebar-test:menu',menu)},toggleMaximize(){ipcRenderer.send('titlebar-test:maximize')},
// Isolated profile-backed KV stand-in: acknowledge only after the actual write succeeds.
storageGet:key=>localStorage.getItem(key),storageRead:key=>({status:'read',value:localStorage.getItem(key)}),
storageSet(key,value){localStorage.setItem(key,value);return {status:'persisted'}},
storageRemove(key){localStorage.removeItem(key);return {status:'persisted'}},
browser:{guestSnapshot:async()=>({states:[],intents:[],surfaceRequests:[]}),onBrowserEvent(){},credentialList:async()=>[]}
});`);
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/auth/me' && loginMode) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Sign in' } })); return;
      }
      let value = { items: [], total: 0 };
      const agentId = 'titlebar-agent';
      if (isSessionCatalogRequest(url.pathname)) {
        const reply = sessionCatalogFixtureResponse(url.href, [{ id: 'titlebar-session', binding_state: 'bound', connection_id: 'titlebar-engine', product_id: 'titlebar-product', engine_session_id: 'titlebar-session', agent_id: agentId, title: 'Titlebar fixture', created_at: '', updated_at: '' }]);
        res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.json));
        return;
      }
      if (url.pathname === '/api/engine-connections') value = { connections: [{ connection_id: 'titlebar-engine', owner_user_id: 'titlebar-test', name: 'Titlebar fixture', kind: 'builtin_local', endpoint: 'http://127.0.0.1:65530', product_id: 'titlebar-product', connection_revision: '1', product_auth_version: '1', product_key_version: '1', state: 'active', credential_configured: true, configuration_sharing_allowed: true, created_at: '', updated_at: '' }] };
      if (url.pathname === '/api/sessions/timeline/read') value = observationOpening('titlebar-session', agentId, { agent: initial.agent });
      if (url.pathname === '/api/sessions/updates/subscribe') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: live_snapshot\ndata: {"items":[]}\n\n');
        return;
      }
      if (url.pathname === '/api/auth/me') value = { authEnabled: false, user: { userId: 'titlebar-test', username: 'titlebar-test' } };
      if (url.pathname === '/api/auth/config') value = { authEnabled: true, loginUiEnabled: false };
      if (url.pathname === '/api/sessions/status') value = { items: [], server_time: new Date().toISOString() };
      if (url.pathname === '/api/devices/status') value = { devices: [], engine_reachable: true };
      if (url.pathname === '/api/devices') value = { items: [{ id: 'local', device_id: 'local', type: 'local',
        enabled: true, managed_by: 'builtin', name: 'Local device', config: { root_path: '/sandbox-fixture-root' } }], default_device_id: 'local' };
      if (url.pathname === '/api/permission/presets') value = { presets: [] };
      if (url.pathname === '/api/settings') value = {};
      if (url.pathname === '/api/models/model-policy') value = [];
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); return;
    }
    const target = path.resolve(frontend, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (!target.startsWith(frontend + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end(); return; }
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }[path.extname(target)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime }); fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (const platform of ['darwin', 'win32', 'web']) {
    loginMode = false;
    console.log('Checking isolated titlebar platform:', platform);
    win = new BrowserWindow({ show: false, width: 1100, height: 800, titleBarStyle: 'hiddenInset', webPreferences: { partition: `titlebar-${platform}`, preload, contextIsolation: true, nodeIntegration: false, additionalArguments: [`--titlebar-platform=${platform}`] } });
    windows.push(win);
    const errors = [];
    win.webContents.on('console-message', ({ level, message }) => { if (level === 'error' && /Uncaught|TypeError|ReferenceError/.test(message)) { errors.push(message); console.error('[titlebar fixture]', message); } });
    await win.loadURL(`http://127.0.0.1:${server.address().port}/#/`);
    await until(() => js(`!!document.querySelector('.sidebar-toggle-btn')`), 'home mounted');
    if (platform === 'web') {
      assert.equal(await js(`document.querySelectorAll('[data-testid="desktop-titlebar"]').length`), 0);
      continue;
    }
    await until(() => js(`!!document.querySelector('[data-testid="desktop-titlebar"]')`), 'desktop titlebar exists');
    // The band hugs the top edge, spans the window and is what the user drags.
    const band = await js(`(()=>{const el=document.querySelector('[data-testid="desktop-titlebar"]'),r=el.getBoundingClientRect();return {x:r.x,y:r.y,height:r.height,right:r.right,bottom:r.bottom,width:innerWidth,region:getComputedStyle(el).webkitAppRegion}})()`);
    assert.equal(band.y, 0); assert.ok(band.height > 0 && band.height < 80, 'the drag band is a strip along the top, not the whole window');
    assert.equal(band.right, band.width); assert.equal(band.region, 'drag');
    assert.ok(band.x >= 0 && band.x < band.width / 2, 'the band starts at or near the window edge (macOS leaves room for the native controls)');
    if (platform === 'win32') {
      // The band is a caption bar: page content begins underneath it instead of being covered by it.
      assert.ok(await js(`document.querySelector('.app-content').getBoundingClientRect().top >= ${band.bottom} - 1`), 'page content starts below the Windows caption bar');
      assert.deepEqual(await js(`(() => {
        const box = selector => document.querySelector(selector)?.getBoundingClientRect();
        const row = box('.titlebar-controls'), menu = box('.windows-app-header nav');
        const sidebar = box('.sidebar'), primary = box('.new-session-btn');
        const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        return { controlsAndMenuOverlap: overlaps(row, menu), sidebarUnderCaption: sidebar.top < ${band.bottom} - 1, primaryVisibleInSidebar: primary.bottom <= sidebar.bottom + 1 && primary.height > 0,
          controlsInsideBand: row.top >= ${band.y} && row.bottom <= ${band.bottom} + 1 };
      })()`), { controlsAndMenuOverlap: false, sidebarUnderCaption: false, primaryVisibleInSidebar: true, controlsInsideBand: true });
      assert.equal(await js(`document.querySelectorAll('.windows-app-header nav button').length`), 5);
      await clickUntil('.windows-app-header nav button', async () => openedMenus.includes('file'), 'native File menu request');
      // The native caption buttons take their colours from the active theme and change with it. Read the palette the
      // product last published for each theme, starting from the theme the page already has.
      const paletteFor = async dark => {
        // Start from the opposite theme, whatever the page happens to be in, so the switch is always a real change.
        await js(`document.documentElement.classList.toggle('dark', ${!dark})`);
        await until(() => titlebarPalette, 'native caption palette is published for the starting theme');
        const opposite = { ...titlebarPalette };
        await js(`document.documentElement.classList.toggle('dark', ${dark})`);
        await until(() => titlebarPalette.color !== opposite.color || titlebarPalette.symbolColor !== opposite.symbolColor, `native caption palette follows the ${dark ? 'dark' : 'light'} theme`);
        return { ...titlebarPalette };
      };
      const dark = await paletteFor(true), light = await paletteFor(false);
      assert.notEqual(dark.color, light.color, 'the caption background differs between dark and light');
      assert.notEqual(dark.symbolColor, light.symbolColor, 'the caption symbols differ between dark and light');
      await js(`document.documentElement.classList.remove('dark')`);
    }
    assert.deepEqual(await js(`[...document.querySelectorAll('.titlebar-controls button,.titlebar-controls button *')].map(el=>getComputedStyle(el).webkitAppRegion).filter(value=>value!=='no-drag')`), []);
    await clickUntil('.sidebar-toggle-btn', showing(`(() => { const sidebar = document.querySelector('.chat-layout > .sidebar'); return !sidebar || sidebar.getBoundingClientRect().width === 0 || getComputedStyle(sidebar).visibility === 'hidden'; })()`), 'sidebar collapse button remains clickable');
    await clickUntil('.sidebar-toggle-btn', showing(`(() => { const sidebar = document.querySelector('.chat-layout > .sidebar'); return !!sidebar && sidebar.getBoundingClientRect().width >= 220 && getComputedStyle(sidebar).visibility === 'visible'; })()`), 'sidebar expand button remains clickable');
    win.setSize(700, 800);
    await until(() => js(`!document.querySelector('.chat-layout > .sidebar')`), 'narrow window temporarily collapses sidebar');
    win.setSize(1100, 800);
    await until(() => js(`document.querySelector('.chat-layout > .sidebar')?.getBoundingClientRect().width >= 220`), 'wide window restores expanded preference');
    await js(`document.documentElement.dataset.fullscreen='true'`);
    // In full screen there are no native controls on the left, so the band starts at the window edge.
    if (platform === 'darwin') assert.equal(await js(`document.querySelector('[data-testid="desktop-titlebar"]').getBoundingClientRect().x`), 0);
    await js(`document.documentElement.style.setProperty('${platform === 'win32' ? '--window-controls-right' : '--tb-right'}','140px')`);
    assert.equal(await js(`innerWidth-document.querySelector('[data-testid="desktop-titlebar"]').getBoundingClientRect().right`), 140, 'the band keeps the reserved native-control inset free');
    if (platform === 'win32') {
      assert.deepEqual(await js(`(() => {
        const content = document.querySelector('.app-content'), r = content.getBoundingClientRect();
        // Anything the caption layer draws over the content must not take clicks away from the content.
        const sample = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + 4));
        return { fullWidth: Math.round(r.width) === innerWidth, contentReceivesClicks: !!sample && content.contains(sample) };
      })()`), { fullWidth: true, contentReceivesClicks: true });
    }
    await js(`document.body.classList.add('el-popup-parent--hidden')`);
    assert.equal(await js(`getComputedStyle(document.querySelector('[data-testid="desktop-titlebar"]')).webkitAppRegion`), 'no-drag');
    await js(`document.body.classList.remove('el-popup-parent--hidden')`);
    assert.equal(await js(`getComputedStyle(document.querySelector('[data-testid="desktop-titlebar"]')).webkitAppRegion`), 'drag');
    // A future top-row control and teleported menu inherit the explicit no-drag contract.
    await js(`document.body.insertAdjacentHTML('beforeend','<div id="titlebar-probes" style="position:fixed;left:350px;top:6px;z-index:9000"><button id="probe-button"><span>Top action</span></button><input id="probe-input"><span role="button" tabindex="0">Role action</span><div data-window-no-drag><span>Custom action</span></div><div class="el-popper"><span>Menu content</span></div></div>');window.titlebarClicks=0;document.querySelector('#probe-button').onclick=()=>window.titlebarClicks++;void 0`);
    assert.deepEqual(await js(`[...document.querySelectorAll('#titlebar-probes button,#titlebar-probes button *,#titlebar-probes input,#titlebar-probes [role=button],#titlebar-probes [data-window-no-drag] *,#titlebar-probes .el-popper *')].map(el=>getComputedStyle(el).webkitAppRegion).filter(value=>value!=='no-drag')`), []);
    await clickUntil('#probe-button', showing(`window.titlebarClicks===1`), 'top action click');
    const before = maximizes;
    await js(`for(const selector of ['#probe-button span','#probe-input','#titlebar-probes .el-popper span','#titlebar-probes [data-window-no-drag] span'])document.querySelector(selector).dispatchEvent(new MouseEvent('dblclick',{bubbles:true,clientY:12}))`);
    await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(maximizes, before, 'actions and menus must not maximize on double click');
    await js(`document.querySelector('#titlebar-probes').remove();document.body.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,clientX:400,clientY:12}))`);
    await until(() => maximizes === before + 1, 'blank top double click maximizes exactly once');
    await js(`location.hash='/settings/appearance'`);
    await until(() => js(`!!document.querySelector('.appearance-section')`), 'settings page');
    assert.equal(await js(`getComputedStyle(document.querySelector('.nav-back')).webkitAppRegion`), 'no-drag');
    const settingsBackInset = () => js(`(() => {
      const layout = document.querySelector('.settings-layout').getBoundingClientRect();
      const back = document.querySelector('.nav-back').getBoundingClientRect();
      return back.top - layout.top;
    })()`);
    if (platform === 'win32') {
      assert.ok(await settingsBackInset() <= 12, 'settings navigation starts just below the Windows title bar');
      const [width, height] = win.getContentSize();
      win.setContentSize(700, height);
      await until(() => js(`innerWidth <= 760`), 'compact Windows settings layout');
      assert.ok(await settingsBackInset() <= 12, 'compact Windows settings navigation keeps the same top spacing');
      win.setContentSize(width, height);
      await until(() => js(`innerWidth > 760`), 'restore desktop settings layout');
    }
    const settingsHeading = () => js(`(() => {
      const heading = document.querySelector('.settings-header h2');
      const { left, top } = heading.getBoundingClientRect();
      const { fontSize, fontWeight } = getComputedStyle(heading);
      return { left: Math.round(left), top: Math.round(top), fontSize, fontWeight };
    })()`);
    const appearanceHeading = await settingsHeading();
    await js(`location.hash='/settings/agent'`);
    await until(() => js(`!!document.querySelector('.runtime-settings')`), 'runtime settings page');
    assert.deepEqual(await settingsHeading(), appearanceHeading, 'every settings page puts its title in the same place with the same style');
    await js(`location.hash='/settings/devices'`);
    const localCard = `[...document.querySelectorAll('article')].find(card => card.textContent.includes('sandbox-fixture-root'))`;
    await until(() => js(`!!(${localCard})`), 'local device card');
    if (platform === 'win32') {
      await until(() => js(`/^(Configured|已配置)$/.test((${localCard}).querySelector('[role="status"]')?.textContent.trim() ?? '')`),
        'configured Windows sandbox inside the local device card');
      const setupButton = `[...(${localCard}).querySelectorAll('button')].find(button => /Configure sandbox|配置沙箱/.test(button.textContent))`;
      assert.equal(await js(`Boolean(${setupButton})`), false, 'a configured sandbox has no setup action');
      await js(`localStorage.setItem('simulate-unconfigured-sandbox','1'); location.hash='/settings/appearance'`);
      await until(() => js(`!!document.querySelector('.appearance-section')`), 'leave device settings');
      await js(`location.hash='/settings/devices'`);
      await until(() => js(`/^(Not configured|尚未配置)$/.test((${localCard})?.querySelector('[role="status"]')?.textContent.trim() ?? '')`),
        'unconfigured Windows sandbox has the setup action');
      await js(`(${setupButton}).click(); localStorage.removeItem('simulate-unconfigured-sandbox')`);
      await until(() => js(`/Command and terminal checks passed|命令和终端检查通过/.test((${localCard}).textContent)`),
        'sandbox command and terminal check result');
    } else {
      assert.equal(await js(`/Windows sandbox|Windows 沙箱/i.test((${localCard}).textContent)`), false);
    }
    assert.equal(await js(`document.body.textContent.includes('aw-sbx-deadbeef12345')`), false);
    await clickUntil('.nav-back', showing(`!!document.querySelector('.home-view')`), 'settings back button');
    await js(`location.hash='/chat/titlebar-session'`);
    await until(() => js(`!!document.querySelector('.workspace-fixed-toggle')`), 'chat header');
    const collapsed = await js(`document.querySelector('.workspace-fixed-toggle').getAttribute('aria-expanded')`);
    await assertWorkspaceDragClearance(`${platform}: initial panel`);
    await clickUntil('.workspace-fixed-toggle', showing(`document.querySelector('.workspace-fixed-toggle').getAttribute('aria-expanded')!==${JSON.stringify(collapsed)}`), 'workspace expand/collapse');
    await assertWorkspaceDragClearance(`${platform}: toggled panel`);
    if (collapsed === 'true') await clickUntil('.workspace-fixed-toggle', showing(`document.querySelector('.workspace-fixed-toggle').getAttribute('aria-expanded')===${JSON.stringify(collapsed)}`), 'workspace restored for the geometry matrix');
    // sendInputEvent alone bypasses the OS non-client hit test. Also require physical
    // separation from every declared drag rectangle, at both caption insets/font sizes.
    for (const inset of [0, 140]) {
      for (const fontSize of [16, 20]) {
        await js(`document.documentElement.style.setProperty('--tb-right','${inset}px');document.documentElement.style.fontSize='${fontSize}px'`);
        for (const expanded of ['false', 'true']) {
          const expandedNow = () => js(`document.querySelector('.workspace-fixed-toggle').getAttribute('aria-expanded')`);
          if (await expandedNow() !== expanded) {
            await click('.workspace-fixed-toggle', async () => (await expandedNow()) === expanded);
          }
          await assertWorkspaceDragClearance(`${platform}/${inset}/${fontSize}/${expanded}`);
        }
      }
    }
    await js(`document.documentElement.style.setProperty('${platform === 'win32' ? '--window-controls-right' : '--tb-right'}','140px');document.documentElement.style.removeProperty('font-size')`);
    await until(() => js(`!!document.querySelector('.sd-tab')`), 'right panel tabs');
    assert.deepEqual(await js(`[...document.querySelectorAll('.workspace-fixed-toggle,.workspace-fixed-toggle *,.statusbar-edit-btn,.statusbar-edit-btn *,.sd-tab,.sd-tab *')].map(el=>getComputedStyle(el).webkitAppRegion).filter(value=>value!=='no-drag')`), []);
    await clickUntil('.sd-add', showing(`document.querySelectorAll('.sd-tabs .sd-tab').length===2`), 'explicit second workbench tab');
    // Find the workbench tabs by their accessible role (each tab sits in its own row of the tablist) and read which
    // one is selected from aria-selected, the contract assistive technology sees.
    const workbenchTab = index => `[role="tablist"] > :nth-child(${index}) [role="tab"]`;
    const tabSelected = index => showing(`document.querySelector(${JSON.stringify(workbenchTab(index))}).getAttribute('aria-selected')==='true'`);
    await clickUntil(workbenchTab(1), tabSelected(1), 'first workbench tab is selectable');
    await clickUntil(workbenchTab(2), tabSelected(2), 'right panel tab remains clickable');
    const beforeHeader = maximizes;
    await js(`document.querySelector('.statusbar-fill').dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,clientX:400,clientY:12}))`);
    await until(() => maximizes === beforeHeader + 1, 'shared and local drag handlers maximize only once');
    await clickUntil('.statusbar-edit-btn', showing(`!!document.querySelector('.el-message-box input')`), 'rename button opens real dialog');
    await until(() => js(`getComputedStyle(document.querySelector('[data-testid="desktop-titlebar"]')).webkitAppRegion==='no-drag'`), 'modal disables top drag');
    const beforeModal = maximizes;
    await js(`document.body.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,clientX:400,clientY:12}))`);
    await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(maximizes, beforeModal);
    await js(`document.querySelector('.el-message-box__close').click()`);
    await until(() => js(`!document.body.matches('.el-popup-parent--hidden,.el-message-box-parent--hidden,.el-dialog-parent--hidden,.el-drawer-parent--hidden')`), 'dialog closes and drag resumes');
    await js(`location.hash='/settings/appearance'`);
    await until(() => js(`!!document.querySelector('.appearance-section')`), 'leave chat without remounting the app');
    assert.equal(await js(`innerWidth-document.querySelector('[data-testid="desktop-titlebar"]').getBoundingClientRect().right`), 140, 'same-page route change restores the titlebar strip');
    loginMode = true;
    await win.loadURL(`http://127.0.0.1:${server.address().port}/?titlebar-login=1#/login`);
    await until(() => js(`!!document.querySelector('.login-page')`), 'login page');
    assert.equal(await js(`getComputedStyle(document.querySelector('[data-testid="desktop-titlebar"]')).webkitAppRegion`), 'drag');
    assert.equal(await js(`(() => { const band=document.querySelector('[data-testid="desktop-titlebar"]'); const inset=parseFloat(getComputedStyle(document.documentElement).getPropertyValue('${platform === 'win32' ? '--window-controls-right' : '--tb-right'}')) || 0; return innerWidth-band.getBoundingClientRect().right-inset; })()`), 0, 'leaving chat restores the full strip up to native caption controls');
    assert.deepEqual(errors, []);
  }
  console.log('PASS production Electron titlebar: full top strip, macOS native-control/fullscreen offsets, Windows caption reservation, sidebar expand/collapse, settings navigation, custom controls, menus, modal suspension, guarded double click, Web absence');
}
run().then(() => finish(0), error => { console.error(error.stack || error); finish(1); });
async function finish(code) {
  for (const window of windows) if (!window.isDestroyed()) window.destroy();
  if (server) await new Promise(resolve => server.close(resolve));
  app.exit(code);
}
