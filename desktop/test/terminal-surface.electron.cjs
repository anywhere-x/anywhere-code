// Source-only regression: node desktop/test/run-browser-app.cjs terminal-surface.electron.cjs
// Uses installed Electron + an ephemeral Vite fixture. Never builds shared dist, starts
// product main/backend, reads a product profile, or creates a device PTY.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const profile = process.env.ANYWHERE_TEST_PROFILE;
assert.ok(profile && path.basename(profile).startsWith('anywhere-electron-e2e-'), 'Use the isolated run-browser-app.cjs runner');
assert.equal(fs.realpathSync(profile), profile);
for (const key of ['userData', 'sessionData']) app.setPath(key, profile);
app.setPath('cache', path.join(profile, 'cache'));
for (const flag of ['use-mock-keychain', 'disable-background-networking', 'disable-component-update', 'disable-gpu', 'no-proxy-server']) app.commandLine.appendSwitch(flag);
app.on('window-all-closed', () => {});
const root = path.resolve(__dirname, '../../frontend');
const evidence = [], errors = [], blocked = [];
let server, win, origin = '';
app.on('session-created', session => {
  session.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
  session.webRequest.onBeforeRequest((details, reply) => {
    const allowed = details.url.startsWith(origin + '/') || details.url.startsWith(origin.replace('http:', 'ws:') + '/') || /^(about:|data:|blob:)/.test(details.url);
    if (!allowed) blocked.push(details.url);
    reply({ cancel: !allowed });
  });
});

const entry = `
import { createApp, h, reactive, nextTick } from 'vue';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
import 'element-plus/theme-chalk/dark/css-vars.css';
import '/src/styles/common.css';
import '/src/styles/theme/light.css';
import '/src/styles/theme/dark.css';
import TerminalPanel from '/src/components/chat/TerminalPanel.vue';
import { i18n } from '/src/i18n/index.ts';
import { adoptUserScope } from '/src/utils/userScope.ts';
localStorage.setItem('app.locale', 'zh-CN');
adoptUserScope('terminal-surface-fixture');
i18n.global.locale.value = 'zh-CN';
const state = reactive({ active: 'a', mounted: true, failOpen: false, delayOpen: false, workspacesLoading: false, workspacesError: '',
  workspaces: [{ id: 'work-a', name: '夹具目录 A', device_id: 'fixture-device', path: '/fixture/project-a' }, { id: 'work-b', name: '夹具目录 B', device_id: 'fixture-remote', path: '/fixture/project-b' }],
  devices: [{ device_id: 'fixture-device', name: '夹具设备', type: 'http', enabled: true }, { device_id: 'fixture-remote', name: '远端夹具', type: 'http', enabled: true }] });
const calls = [], streams = new Map(), records = new Map();
let serial = 0, releaseOpen;
const rawFetch = window.fetch.bind(window);
const frame = (data, next_offset) => new TextEncoder().encode('data: ' + JSON.stringify({ event: 'output', data_base64: btoa(data), next_offset }) + '\\n\\n');
window.fetch = async (url, init = {}) => {
  const pathname = new URL(url, location.href).pathname;
  if (!pathname.startsWith('/api/')) return rawFetch(url, init);
  if (!pathname.startsWith('/api/terminals/')) throw new Error('Unexpected fixture API ' + pathname);
  const body = init.body ? JSON.parse(init.body) : {};
  calls.push({ path: pathname, body });
  if (pathname.endsWith('/open')) {
    if (state.delayOpen) await new Promise(resolve => { releaseOpen = resolve; });
    if (state.failOpen) return Response.json({ code: 'DEVICE_UNREACHABLE', error: 'Fixture device offline' }, { status: 503 });
    // This fixture has one session. Count successful creations, including closed
    // rows: deleting an active record must never reuse its ordinal; failures do not count.
    const ordinal = ++serial;
    const row = { ...body, terminal_id: 'fixture-terminal-' + ordinal,
      label: body.label || (body.default_label_prefix ? body.default_label_prefix + ' ' + ordinal : undefined) };
    records.set(row.terminal_id, row);
    return Response.json(row);
  }
  if (pathname.endsWith('/list')) return Response.json({ terminals: [...records.values()] });
  if (pathname.endsWith('/close')) { records.delete(body.terminal_id); return Response.json({ state: 'closed' }); }
  if (pathname === '/api/terminals/input') return Response.json({
    terminal_id: 'fixture-runtime-terminal', input_id: body.input_id, accepted: true, duplicate: false,
  });
  if (pathname.endsWith('/output')) return new Response(new ReadableStream({ start(controller) {
    streams.set(body.terminal_id, controller);
    if (!body.offset) controller.enqueue(frame('fixture shell ready\\r\\n', 21));
    init.signal?.addEventListener('abort', () => { if (streams.get(body.terminal_id) === controller) streams.delete(body.terminal_id); controller.error(new DOMException('aborted', 'AbortError')); }, { once: true });
  } }));
  return Response.json({ accepted: true });
};
const handles = {};
const application = createApp({ setup: () => () => h('div', { id: 'fixture-board', style: 'height:100%;display:flex;flex-direction:column;padding:8px' }, [
  h('div', { role: 'tablist', 'aria-label': 'fixture outer tabs' }, ['a','b'].map(id => h('button', { role: 'tab', 'aria-selected': state.active === id, onClick: () => state.active = id }, id))),
  h('div', { style: 'position:relative;flex:1;min-height:0;border:1px solid var(--color-border-lighter);border-radius:12px;overflow:hidden;background:var(--color-bg-primary)' }, state.mounted ? ['a','b'].map(id => h('section', {
    id: 'panel-' + id, role: 'tabpanel', 'aria-hidden': state.active !== id, inert: state.active !== id,
    style: 'position:absolute;inset:0;visibility:' + (state.active === id ? 'visible' : 'hidden'),
  }, [h(TerminalPanel, { ref: value => handles[id] = value, sessionId: 'fixture-session', instanceId: 'fixture-' + id, flat: true, active: state.active === id, devices: state.devices, workspaces: state.workspaces, workspacesLoading: state.workspacesLoading, workspacesError: state.workspacesError, workspace: '/unrelated-active-cwd', workspaceDeviceId: 'unrelated-device' })])) : [])
]) });
application.use(ElementPlus); application.use(i18n); application.mount('#app');
window.fixture = { state, calls, records, handles, nextTick, release: () => releaseOpen?.(),
  write: (id, data) => streams.get(id).enqueue(frame(data, 21 + data.length)),
  unmount: () => application.unmount(),
};
`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = source => win.webContents.executeJavaScript(source, true);
async function until(check, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) { if (await check()) return; await sleep(25); }
  throw new Error('Timed out: ' + label);
}
async function click(selector) {
  const p = await js(`(() => { const el=document.querySelector(${JSON.stringify(selector)}),r=el.getBoundingClientRect(); if(!el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) throw new Error('Click target covered'); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}; })()`);
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...p, button: 'left', clickCount: 1 });
}
async function inspectPicker() {
  const posix = '/fixture/' + 'long-parent-directory/'.repeat(7) + 'project-posix';
  const windows = 'C:\\fixture\\' + 'long-parent-directory\\'.repeat(7) + 'project-windows';
  const custom = '/fixture/' + 'another-long-parent/'.repeat(8) + 'custom-project';
  const cases = [
    { id: 'layout-posix', name: posix, device_id: 'fixture-device', path: posix },
    { id: 'layout-windows', device_id: 'fixture-remote', path: windows },
    { id: 'layout-custom', name: '自定义短名', device_id: 'fixture-unknown', path: custom },
  ];
  const names = ['project-posix', 'project-windows', '自定义短名'];
  const original = await js('JSON.parse(JSON.stringify({workspaces:fixture.state.workspaces,devices:fixture.state.devices}))');
  await js(`fixture.state.workspaces=${JSON.stringify(cases)};fixture.state.devices[0].type='local';fixture.state.devices[1].name='用于目录布局验收的超长远端设备名称—remote-fixture-device-with-an-extra-long-name';fixture.state.devices.push({device_id:'fixture-unknown',name:fixture.state.devices[1].name,type:'unregistered-fixture-type',enabled:true});`);
  const inside = (inner, outer, label) => {
    assert.ok(inner.width > 0 && inner.height > 0, label + ': has painted geometry');
    assert.ok(inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1, label + ': stays inside its container');
  };
  for (const width of [240, 604]) {
    win.setContentSize(width, 641);
    await until(() => js(`innerWidth===${width}`), 'picker viewport width');
    for (const theme of ['light', 'dark']) {
      await js(`document.documentElement.classList.toggle('dark',${theme === 'dark'});fixture.state.workspaces=${JSON.stringify(cases)};`);
      await js('fixture.nextTick().then(()=>new Promise(requestAnimationFrame))');
      // Theme changes animate option backgrounds. Capture the settled CSS surface,
      // otherwise a correct layout can be photographed with the previous theme fill.
      await until(() => js('document.getAnimations().every(animation=>animation.playState!=="running"&&animation.playState!=="pending")'), 'directory theme transitions finished');
      const label = `directory-picker/${width}/${theme}`;
      const g = await js(`(() => {
        const root=document.querySelector('#panel-a'),card=root.querySelector('.terminal-card'),heading=root.querySelector('.terminal-workspace-heading'),list=root.querySelector('.terminal-workspaces');
        const rect=el=>el.getBoundingClientRect().toJSON(),describe=el=>({rect:rect(el),text:el.textContent,title:el.title,tag:el.tagName});
        // Where the last directory of a long path is painted, found through the text itself so the component's
        // internal markup is not assumed.
        const finalDirectory = code => {
          const walker=document.createTreeWalker(code,NodeFilter.SHOW_TEXT),found=[];let node;while(node=walker.nextNode())if(node.data.trim())found.push(node);
          const last=found[found.length-1],start=Math.max(last.data.lastIndexOf('/'),last.data.lastIndexOf(String.fromCharCode(92)))+1;
          const range=document.createRange();range.setStart(last,start);range.setEnd(last,last.data.length);
          return range.getBoundingClientRect().toJSON();
        };
        return {card:rect(card),heading:rect(heading),title:rect(heading.querySelector('h2')),hint:rect(heading.querySelector('p')),emblem:rect(heading.querySelector('.terminal-workspace-emblem')),list:rect(list),
          rows:[...list.querySelectorAll('button')].map(button=>{const glyph=button.querySelector('.terminal-workspace-device svg'),code=button.querySelector('code');
            return {button:rect(button),folder:rect(button.querySelector('.terminal-workspace-folder')),name:describe(button.querySelector('strong')),device:describe(button.querySelector('.terminal-workspace-device')),deviceName:(()=>{const el=button.querySelector('.terminal-workspace-device-name');return {...rect(el),scrollWidth:el.scrollWidth,clientWidth:el.clientWidth};})(),
              path:{...describe(code),clip:rect(code),suffix:finalDirectory(code)},
              glyph:{rect:rect(glyph),tag:glyph.tagName,hidden:glyph.getAttribute('aria-hidden'),children:glyph.children.length},
              hits:[button,button.querySelector('.terminal-workspace-folder svg'),button.querySelector('strong'),button.querySelector('.terminal-workspace-device'),glyph,code].map(el=>{const r=rect(el);return button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})};})};
      })()`);
      evidence.push({ label, ...g });
      inside(g.heading, g.card, label + ' heading');
      inside(g.title, g.heading, label + ' title');
      inside(g.hint, g.heading, label + ' hint');
      inside(g.emblem, g.heading, label + ' terminal emblem');
      inside(g.list, g.card, label + ' list');
      assert.equal(g.rows.length, cases.length, label + ': all cases rendered');
      g.rows.forEach((row, index) => {
        const item = label + '/' + index;
        inside(row.button, g.list, item + ' button');
        inside(row.folder, row.button, item + ' folder');
        for (const key of ['name', 'device', 'path']) inside(row[key].rect, row.button, item + '/' + key);
        assert.equal(row.name.text, names[index], item + ': short name preserves custom names and normalizes path names');
        assert.equal(row.name.title, names[index], item + ': short name tooltip');
        assert.equal(row.path.text, cases[index].path, item + ': full path is unchanged');
        assert.equal(row.path.title, cases[index].path, item + ': full path tooltip is unchanged');
        // A long path must neither push the row wider nor lose its end: it stays on one line and the last directory
        // in the path is still on screen. How the leading part is clipped is the component's business.
        inside(row.path.clip, row.path.rect, item + ': the visible part of the path fits inside the row');
        assert.ok(row.path.rect.height < row.path.rect.width, item + ': a long path stays on one line');
        inside(row.path.suffix, row.path.clip, item + ': the final directory of a long path is visible');
        assert.ok(row.hits.every(Boolean), item + ': button, icon, name, badge and path are unobstructed');
        assert.ok(row.name.rect.bottom <= row.device.rect.top + 1 || row.name.rect.right <= row.device.rect.left + 1, item + ': name and badge do not overlap');
        if (width === 240) assert.ok(row.device.rect.top >= row.name.rect.bottom - 1, item + ': badge wraps below title at narrow width');
        inside(row.deviceName, row.device.rect, item + ': device label');
        inside(row.glyph.rect, row.device.rect, item + ': device glyph');
        assert.equal(row.glyph.tag.toLowerCase(), 'svg', item + ': device glyph is actual SVG');
        assert.equal(row.glyph.hidden, 'true', item + ': decorative device glyph is aria-hidden');
        assert.ok(row.glyph.children > 0, item + ': device glyph has artwork');
        assert.ok(row.glyph.rect.width > 0 && row.glyph.rect.height > 0 && row.glyph.rect.width <= row.button.width, item + ': device glyph is sized within its row');
        assert.ok(row.glyph.rect.right <= row.deviceName.left, item + ': device glyph leads label without overlap');
        if (index > 0) {
          // A long device name is shortened for display, never allowed to widen the row, and its full text stays reachable.
          assert.ok(row.deviceName.scrollWidth > row.deviceName.clientWidth, item + ': a long device label is clipped to the space it has');
          assert.ok(row.device.rect.right <= row.button.right + 1, item + ': a long device label does not widen the row');
          assert.ok(row.device.title.includes('remote-fixture-device'), item + ': long device tooltip survives');
        }
      });
      if (process.env.ANYWHERE_TERMINAL_PICKER_SCREENSHOTS === '1') {
        const artifact = `/tmp/anywhere-terminal-picker-${width}-${theme}.png`;
        fs.writeFileSync(artifact, (await win.webContents.capturePage()).toPNG());
        console.log('Terminal picker screenshot:', artifact);
      }
      // Check actual visible status geometry at both widths and themes, not just DOM presence.
      for (const status of ['loading', 'error', 'empty']) {
        await js(`fixture.state.workspacesLoading=${status === 'loading'};fixture.state.workspacesError=${JSON.stringify(status === 'error' ? 'Fixture workspaces unavailable' : '')};fixture.state.workspaces=${JSON.stringify(status === 'empty' ? [] : cases)};fixture.nextTick()`);
        const statusGeometry = await js(`(() => {const el=document.querySelector('#panel-a ${status === 'error' ? '[role="alert"]' : '[role="status"]'}'),style=getComputedStyle(el);return {text:el.textContent,rect:el.getBoundingClientRect().toJSON(),visible:style.visibility!=='hidden'&&style.display!=='none',card:document.querySelector('#panel-a .terminal-card').getBoundingClientRect().toJSON()};})()`);
        assert.ok(statusGeometry.visible && statusGeometry.text.trim(), label + '/' + status + ': status has visible text');
        inside(statusGeometry.rect, statusGeometry.card, label + '/' + status);
      }
      await js(`fixture.state.workspacesError='';fixture.state.workspaces=${JSON.stringify(cases)};fixture.nextTick()`);
    }
  }
  // Real trusted clicks on the decorative icon, badge, and path must bubble to the
  // owning directory. Deliberately failed synthetic opens allocate no fixture PTY.
  const before = await js('fixture.calls.length');
  await js('fixture.state.failOpen=true');
  for (const [index, target] of ['.terminal-workspace-folder svg', '.terminal-workspace-device', 'code'].entries()) {
    await click(`#panel-a .terminal-workspaces li:nth-child(${index + 1}) ${target}`);
    await until(() => js(`fixture.calls.slice(${before}).filter(c=>c.path.endsWith('/open')).length===${index + 1}&&!document.querySelector('#panel-a button:disabled')&&!!document.querySelector('#panel-a .terminal-error')`), 'decorative child click reaches directory open');
  }
  assert.deepEqual(await js(`fixture.calls.slice(${before}).map(c=>({path:c.path,cwd:c.body.cwd,device_id:c.body.device_id}))`), cases.map(item => ({path:'/api/terminals/open',cwd:item.path,device_id:item.device_id})), 'Each synthetic child click opens exactly its own full cwd/device');
  assert.equal(await js('fixture.records.size'), 0, 'Synthetic layout checks allocate no PTY');
  await js(`fixture.calls.splice(${before});fixture.state.failOpen=false;fixture.state.workspaces=${JSON.stringify(original.workspaces)};fixture.state.devices=${JSON.stringify(original.devices)};document.documentElement.classList.remove('dark');fixture.nextTick()`);
  win.setContentSize(604, 641);
  await until(() => js('innerWidth===604'), 'restore original viewport before PTY checks');
}
async function create(id) {
  await click('#panel-' + id + ' .terminal-workspaces li:last-child button');
  await until(() => js(`!!document.querySelector('#panel-${id} .xterm-rows') && fixture.calls.some(c=>c.path.endsWith('/resize'))`), 'one directory click creates a fitted real xterm');
  assert.equal(await js(`!!document.querySelector('[role="dialog"]')`), false, 'No second device-picker step');
  await sleep(100);
}
async function geometry(id) {
  return js(`(() => {
    const panel=document.querySelector('#panel-${id}'),host=panel.querySelector('.terminal-xterm'),xterm=host.querySelector('.xterm'),screen=host.querySelector('.xterm-screen'),viewport=host.querySelector('.xterm-viewport'),scrollable=host.querySelector('.xterm-scrollable-element');
    const rect=el=>el.getBoundingClientRect().toJSON(),bg=el=>getComputedStyle(el).backgroundColor;
    const rows=[...screen.querySelector('.xterm-rows').children],measure=host.querySelector('.xterm-char-measure-element'),scrollbar=scrollable.querySelector('.scrollbar.vertical');
    return { host:rect(host),xterm:rect(xterm),screen:rect(screen),viewport:rect(viewport),scrollable:rect(scrollable),rowHeight:rect(rows[0]).height,rows:rows.length,
      cellWidth:rect(measure).width/measure.textContent.length,scrollbarWidth:rect(scrollbar).width,
      colors:{host:bg(host),xterm:bg(xterm),screen:bg(screen),viewport:bg(viewport),scrollable:bg(scrollable)},
      resize:fixture.calls.filter(c=>c.path.endsWith('/resize')&&c.body.terminal_id==='fixture-terminal-${id === 'a' ? 1 : 2}').at(-1)?.body,
      remaining:rect(host).height-rect(screen).height,
      cursor:!!screen.querySelector('.xterm-cursor'), focused:document.activeElement===xterm.querySelector('textarea') };
  })()`);
}
// `expected` names the theme surface the terminal should paint in; it is compared with what the host itself paints,
// so a new theme palette does not have to be restated here, while a strip of the wrong colour at the bottom still fails.
async function inspect(label, id) {
  await sleep(70);
  const g = await geometry(id);
  const image = await win.webContents.capturePage();
  const bitmap = image.toBitmap(), size = image.getSize();
  const scale = size.width / await js('innerWidth');
  const samples = [];
  // Probe the full-width integer-row remainder, plus the outside host padding.
  for (const fraction of [.1,.4,.7,.95]) {
    for (const y of [g.host.bottom - 2, g.host.bottom + 3]) {
      const x = g.host.left + g.host.width * fraction;
      const offset = (Math.floor(y * scale) * size.width + Math.floor(x * scale)) * 4;
      samples.push([bitmap[offset + 2], bitmap[offset + 1], bitmap[offset]]);
    }
  }
  evidence.push({ label, ...g, pixels: samples });
  for (const [name, value] of Object.entries(g.colors)) assert.equal(value, g.colors.host, label + ': ' + name + ' uses the same surface as its host');
  assert.ok(g.remaining >= -.5 && g.remaining < g.rowHeight + 1, label + ': only a fractional row is left, not a missing fitted row');
  assert.equal(g.rows, Math.floor(g.host.height / g.rowHeight), label + ': integer rows fill the usable host height');
  assert.equal(g.resize.rows, g.rows, label + ': API rows match the actual rendered rows');
  assert.equal(g.resize.cols, Math.floor((Math.floor(g.host.width) - g.scrollbarWidth) / g.cellWidth), label + ': API columns use the measured character width and scrollbar budget');
  assert.ok(Math.abs(g.screen.width - g.cellWidth * g.resize.cols) < 1, label + ': screen width matches the column count');
  assert.ok(Math.abs(g.screen.height - g.rowHeight * g.rows) < 1, label + ': screen geometry matches the row count');
  // What the user sees at the bottom of the terminal must be the same paint as the terminal's own surface: no strip
  // of another colour, whichever palette the theme uses.
  const surface = g.colors.host.match(/\d+(?:\.\d+)?/g).map(Number);
  for (const pixel of samples) for (const channel of [0, 1, 2]) assert.ok(Math.abs(pixel[channel] - surface[channel]) <= 2, label + ': no bottom strip on screenshot; ' + JSON.stringify({ pixel, surface: g.colors.host }));
  return g;
}
(async () => {
  try {
    await app.whenReady();
    const { createServer } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
    const { default: vue } = await import(pathToFileURL(path.join(root, 'node_modules/@vitejs/plugin-vue/dist/index.mjs')).href);
    server = await createServer({ root, configFile: false, cacheDir: path.join(profile, 'vite-cache'), logLevel: 'error', resolve: { alias: { '@': path.join(root, 'src') } }, optimizeDeps: { entries: [] }, plugins: [vue(), {
      name: 'terminal-surface-fixture',
      resolveId(id) { if (id === '/__terminal_fixture.js') return '\0terminal-surface-fixture'; },
      load(id) { if (id === '\0terminal-surface-fixture') return entry; },
      configureServer(vite) { vite.middlewares.use((req,res,next) => {
        if (req.url !== '/') return next();
        res.setHeader('Content-Type','text/html'); res.end('<!doctype html><html><body><div id="app"></div><script type="module" src="/__terminal_fixture.js"></script></body></html>');
      }); },
    }], server: { host: '127.0.0.1', port: 19173, strictPort: true } });
    await server.listen(); origin = 'http://127.0.0.1:' + server.httpServer.address().port;
    win = new BrowserWindow({ width: 604, height: 641, show: true, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.on('console-message', event => { if (event.level === 'error') { errors.push(event.message); console.error('Renderer:', event.message); } });
    await win.loadURL(origin);
    await until(() => js('!!window.fixture && !!document.querySelector(".terminal-workspace-option")'), 'real TerminalPanel mounted');
    // What a user can report about an empty terminal panel: it has a title, an illustration, and one choice per
    // project directory showing the path and the device together — and nothing else to click. Sizes, corner radii,
    // borders and colours are the theme's business.
    const empty = await js(`(() => {const root=document.querySelector('#panel-a'),icon=root.querySelector('svg'),button=root.querySelector('.terminal-workspace-option');
      return {icon:icon&&icon.getBoundingClientRect().toJSON(),title:root.querySelector('h2')?.textContent,options:[...root.querySelectorAll('.terminal-workspace-option')].map(el=>el.textContent),buttons:[...root.querySelectorAll('button')].map(el=>el.textContent)};})()`);
    assert.ok(empty.icon && empty.icon.width > 0 && empty.icon.height > 0, 'The empty panel has an illustration');
    assert.ok(empty.title, 'Directory chooser has a short semantic title');
    assert.equal(empty.options.length,2,'All current-project workspaces are available');
    assert.ok(empty.options[1].includes('/fixture/project-b')&&empty.options[1].includes('远端夹具'),'Path and device are visible together');
    assert.equal(empty.buttons.length,2,'No extra new-terminal or device-selection button');
    evidence.push({ label:'directory-picker', ...empty });
    await inspectPicker();
    // Source loading/error/empty are separate from an open failure and do not guess a cwd.
    await js('fixture.state.workspacesLoading=true');
    await until(() => js(`!!document.querySelector('#panel-a [role="status"]')&&!document.querySelector('#panel-a .terminal-workspace-option')`),'directory source loading');
    await js('fixture.state.workspacesLoading=false;fixture.state.workspacesError="Fixture workspaces unavailable"');
    await until(() => js(`document.querySelector('#panel-a [role="alert"]')?.textContent==='Fixture workspaces unavailable'`),'directory source error');
    await js('fixture.state.workspacesError="";fixture.state.workspaces=[]');
    await until(() => js(`!!document.querySelector('#panel-a [role="status"]')&&!document.querySelector('#panel-a button')`),'empty authorized directory list');
    await js(`fixture.state.workspaces=[{id:'work-a',name:'夹具目录 A',device_id:'fixture-device',path:'/fixture/project-a'},{id:'work-b',name:'夹具目录 B',device_id:'fixture-remote',path:'/fixture/project-b'}];fixture.state.failOpen=true`);
    await until(() => js(`document.querySelectorAll('#panel-a .terminal-workspace-option').length===2`),'restore authoritative directory list');
    await click('#panel-a .terminal-workspaces li:last-child button');
    await until(() => js(`!!document.querySelector('#panel-a .terminal-error[role="alert"]')`), 'visible creation failure');
    assert.equal(await js(`document.querySelector('#panel-a .terminal-workspace-option').disabled`), false,'The same directory can retry');
    await js('fixture.state.failOpen=false;fixture.state.delayOpen=true');
    await click('#panel-a .terminal-workspaces li:last-child button');
    await until(() => js(`document.querySelector('#panel-a .terminal-workspace-option').disabled&&!!document.querySelector('#panel-a button [role="status"]')`), 'loading prevents duplicate opens');
    await js('fixture.state.delayOpen=false;fixture.release()');
    await until(() => js(`!!document.querySelector('#panel-a .xterm-rows')&&fixture.calls.some(c=>c.path.endsWith('/resize'))`), 'first PTY creation fitted');
    assert.deepEqual(await js(`fixture.calls.filter(c=>c.path.endsWith('/open')).map(c=>({cwd:c.body.cwd,device_id:c.body.device_id}))`),[{cwd:'/fixture/project-b',device_id:'fixture-remote'},{cwd:'/fixture/project-b',device_id:'fixture-remote'}],'The clicked directory owns cwd/device selection, including retry');
    assert.deepEqual(await js(`fixture.calls.filter(c=>c.path.endsWith('/open')).map(c=>({hasLabel:Object.hasOwn(c.body,'label'),prefix:c.body.default_label_prefix}))`),[{hasLabel:false,prefix:'终端'},{hasLabel:false,prefix:'终端'}], 'Flat opens delegate default naming to the server, including failed retry');
    assert.deepEqual(await js(`[...fixture.records.values()].map(row=>({id:row.terminal_id,label:row.label}))`), [{id:'fixture-terminal-1',label:'终端 1'}], 'Failed synthetic and real opens do not consume the first successful ordinal');
    const light = await inspect('light/first-create','a');
    await js('document.documentElement.classList.add("dark")');
    const dark = await inspect('dark/live-theme','a');
    // Switching the theme repaints the terminal surface with it; the colours themselves are the theme's choice.
    assert.notEqual(dark.colors.host, light.colors.host, 'the terminal surface follows a light/dark theme change');
    await click('[role="tablist"] button:last-child'); await create('b');
    assert.deepEqual(await js(`[...fixture.records.values()].map(row=>({id:row.terminal_id,label:row.label}))`), [{id:'fixture-terminal-1',label:'终端 1'},{id:'fixture-terminal-2',label:'终端 2'}], 'Two instances retain distinct server-assigned labels in the same session');
    assert.equal(await js(`fixture.calls.filter(c=>c.path.endsWith('/open')).every(c=>!Object.hasOwn(c.body,'label')&&c.body.default_label_prefix==='终端')`), true, 'Every flat open sends only the default prefix');
    await inspect('dark/second-instance','b');
    const paused = await js('fixture.calls.length');
    win.setContentSize(480, 558);
    // On scaled displays, independently of PTY callbacks, the native window
    // and renderer can differ by a DIP when physical pixels are rounded.
    await until(() => js('Math.abs(innerWidth-480)<=1&&Math.abs(innerHeight-558)<=1'), 'renderer adopts the requested viewport size');
    await until(() => js(`fixture.calls.slice(${paused}).some(c=>c.path.endsWith('/resize')&&c.body.terminal_id==='fixture-terminal-2')`), 'active terminal sends its resize');
    assert.equal(await js(`fixture.calls.slice(${paused}).some(c=>c.path.endsWith('/resize')&&c.body.terminal_id==='fixture-terminal-1')`), false, 'Inactive instance is not resized');
    await inspect('dark/resized','b');
    await js('document.documentElement.classList.remove("dark")');
    await inspect('light/live-theme','b');
    await click('[role="tablist"] button:first-child');
    await until(() => js(`fixture.calls.filter(c=>c.path.endsWith('/resize')&&c.body.terminal_id==='fixture-terminal-1').at(-1)?.body.cols===fixture.calls.filter(c=>c.path.endsWith('/resize')&&c.body.terminal_id==='fixture-terminal-2').at(-1)?.body.cols`), 'reactivation fits current geometry');
    await inspect('light/outer-tab-resume','a');
    const before = await js('fixture.calls.length');
    await click('#panel-a .xterm-screen');
    win.webContents.sendInputEvent({ type:'keyDown',keyCode:'x' }); win.webContents.sendInputEvent({ type:'keyUp',keyCode:'x' });
    await until(() => js(`fixture.calls.slice(${before}).some(c=>c.path==='/api/terminals/input')`), 'trusted keyboard reaches the fixture API');
    const inputs = await js(`fixture.calls.slice(${before}).filter(c=>c.path==='/api/terminals/input').map(c=>c.body)`);
    assert.deepEqual(inputs.map(body => [body.terminal_id, Buffer.from(body.data_base64, 'base64').toString('utf8')]), [['fixture-terminal-1', 'x']]);
    assert.ok(inputs[0].input_id, 'the request identifies its batch');
    assert.equal(await js(`document.activeElement===document.querySelector('#panel-a .xterm-helper-textarea')`), true, 'xterm retains focus');
    await js(`fixture.write('fixture-terminal-1',Array.from({length:150},(_,i)=>'fixture scroll row '+String(i).padStart(3,'0')+'\\r\\n').join(''))`);
    await until(() => js(`document.querySelector('#panel-a .xterm-rows').textContent.includes('fixture scroll row 149')`), 'scrollback rendered');
    const point = await js(`(() => {const r=document.querySelector('#panel-a .xterm-screen').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
    await js(`window.fixture.wheels=[];document.addEventListener('wheel',event=>fixture.wheels.push({trusted:event.isTrusted,delta:event.deltaY,target:event.target.className}),{capture:true});`);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type:'mouseMoved',...point });
    await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type:'mouseWheel',...point,deltaY:-400,deltaX:0 });
    await until(() => js(`!document.querySelector('#panel-a .xterm-rows').textContent.includes('fixture scroll row 149')`), 'normal trusted wheel scroll reaches earlier rows');
    assert.equal(await js('fixture.wheels.some(event=>event.trusted)'),true,'Scrolling uses an actual Chromium wheel event');
    win.webContents.debugger.detach();
    await inspect('light/scrolled','a');
    assert.ok(await js(`!!document.querySelector('#panel-a .xterm-scrollable-element .scrollbar .slider')`), 'Scrollbar slider remains available');
    assert.equal(await js('fixture.calls.filter(c=>c.path.endsWith("/open")).length'),3,'Failed request plus two owned terminals; tab switches do not open more');
    assert.equal(await js('fixture.calls.some(c=>c.path.endsWith("/close"))'),false,'Theme, switching and resize never close a PTY');
    assert.deepEqual(blocked,[],'Fixture never reaches external services');
    assert.deepEqual(errors,[],'No renderer errors');
    console.log('Terminal surface evidence:',JSON.stringify(evidence));
    console.log('Terminal surface Electron regression passed (light/dark, empty/error/loading, two instances, outer tabs, fit, pixels, input, scroll).');
  } catch (error) { console.error(error); if (win && !win.isDestroyed()) console.error('Fixture DOM:', await js('({url:location.href,html:document.body.innerHTML.slice(0,1500),fixture:!!window.fixture,wheels:window.fixture?.wheels,rows:document.querySelector("#panel-a .xterm-rows")?.textContent.slice(-700)})').catch(String)); console.error('Surface evidence:',JSON.stringify(evidence)); process.exitCode=1; }
  finally {
    if (win && !win.isDestroyed()) { await js('window.fixture?.unmount()').catch(()=>{}); win.destroy(); }
    await server?.close(); app.exit(process.exitCode || 0);
  }
})();
