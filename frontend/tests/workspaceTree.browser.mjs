// Real WorkspacePanel + store + event bus; all file/device APIs are isolated fixtures.
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { createEngineConnectionFixture } from './fixtures/engineContext.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const artifacts = process.env.WORKSPACE_TREE_ARTIFACTS;
if (artifacts) await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1050, height: 700 } });
  page.setDefaultTimeout(8000);
  const errors = [], unexpected = [], lists = [];
  let delayed = null, heldRoot = null;
  async function waitForRequestSignal(signal, label, timeout = 8000) {
    let timer;
    try {
      await Promise.race([signal, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}. Directory requests: ${JSON.stringify(lists)}`)), timeout);
      })]);
    } finally { clearTimeout(timer); }
  }
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/workspace-tree-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="fixture" style="height:660px;width:800px;margin:16px auto"></div></body></html>' }));
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const body = request.method() === 'GET' ? {} : request.postDataJSON();
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    const entriesFor = path => [
      { name: `${body.deviceId || 'local'}-file.txt`, type: 'file', size: 12 },
      { name: `root-${body.deviceId}-${path.split('/').filter(Boolean).pop()}.txt`, type: 'file', size: 12 },
      { name: 'same.txt', type: 'file', size: 12 },
    ];
    // The producer-declared git annotations of a listing: the local workspace is a repository
    // whose root file is modified and whose remote twin is untracked.
    const gitFor = path => {
      const base = path.split('/').filter(Boolean).pop();
      const annotated = [
        [`${body.deviceId || 'local'}-file.txt`, true, false],
        [`root-${body.deviceId || 'local'}-${base}.txt`, false, true],
      ].map(([name, modified, untracked]) => ({ name, modified, untracked }));
      return { state: 'repo', repo_root: path, entries: annotated };
    };
    if (url.pathname === '/api/files/list') {
      lists.push({ device: body.deviceId, path: body.path });
      if (heldRoot && body.deviceId === 'local' && body.path === '/work/shared') {
        const held = heldRoot;
        held.started();
        await held.gate;
      }
      if (delayed && body.path === delayed.path) {
        const held = delayed; delayed = null; held.started(); await held.gate;
        return json({ path: body.path, entries: [{ name: 'STALE.txt', type: 'file' }] });
      }
      return json({ path: body.path, entries: entriesFor(body.path), git: gitFor(body.path) });
    }
    if (url.pathname === '/api/files/batch-list') return json({ results: body.paths.map(path => ({ path, entries: entriesFor(path), git: gitFor(path) })) });
    if (url.pathname === '/api/files/stat') return json({ type: 'file', size: 12 });
    if (url.pathname === '/api/files/read') return route.fulfill({ contentType: 'text/plain', body: `${body.location.deviceId}:${body.location.path}` });
    if (url.pathname === '/api/files/get') return route.fulfill({ contentType: 'text/plain', body: `${url.searchParams.get('deviceId')}:${url.searchParams.get('path')}` });
    if (url.pathname === '/api/devices/status') return json(createDeviceStatusFixture([
      { device_id: 'local', type: 'local' }, { device_id: 'remote', online: true }, { device_id: 'offline', online: false },
    ]));
    // Workspace candidates are the product-authorized devices: the active Engine connection plus the managed device
    // catalogue (stores/app.ts standaloneDeviceOptions → workspaceSelection.filterProjectWorkspaces). Both come from
    // the real services, so the fixture serves their endpoints instead of hand-writing a catalogue that no store read.
    if (url.pathname === '/api/engine-connections') return json({ connections: [createEngineConnectionFixture('tree-fixture')] });
    if (url.pathname === '/api/devices') return json({ items: [
      { id: 'builtin:local', device_id: 'local', name: '本机', type: 'local', managed_by: 'builtin', enabled: true },
      { device_id: 'remote', name: '开发机', type: 'http', enabled: true },
      { device_id: 'offline', name: '离线机', type: 'http', enabled: true },
    ], default_device_id: 'local', ssh_devices_available: false });
    unexpected.push({ method: request.method(), path: url.pathname });
    return route.fulfill({ status: 501, body: '{}' });
  });
  await page.goto(`${origin}/workspace-tree-fixture`);
  await page.evaluate(async (deviceStatuses) => {
    const vue = await import('/node_modules/.vite/deps/vue.js');
    const { createPinia } = await import('/node_modules/.vite/deps/pinia.js');
    const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
    const { default: Panel } = await import('/src/components/workspace/WorkspacePanel.vue');
    const { useAppStore } = await import('/src/stores/app.ts');
    const { projectsCache } = await import('/src/caches/resources.ts');
    const { provideSessionBus } = await import('/src/composables/useSessionBus.ts');
    await import('/node_modules/element-plus/dist/index.css');
    await import('/src/styles/common.css');
    await import('/src/styles/theme/light.css');
    await import('/src/styles/theme/dark.css');
    (await import('/src/utils/userScope.ts')).adoptUserScope('tree-fixture');
    // The real services own the two inputs of workspaceChoices: the Engine directory (which devices the active
    // connection authorizes) and the managed device catalogue. Load both through their production endpoints
    // instead of hand-writing a catalogue the store never consults.
    const directory = await (await import('/tests/fixtures/engineContext.ts')).loadEngineContextFixture('tree-fixture');
    if (directory.items.value.length !== 1) throw new Error(`Fixture engine directory did not load: ${JSON.stringify(directory.error.value)}`);
    await (await import('/src/caches/devices.ts')).loadManagedDevices();
    const pinia = createPinia();
    const store = useAppStore(pinia);
    const workspaces = [
      { id: 'web', device_id: 'local', path: '/work/web', name: '网页' },
      { id: 'api', device_id: 'local', path: '/work/api', name: '接口' },
      { id: 'remote', device_id: 'remote', path: '/remote/web', name: '远端网页' },
      { id: 'offline', device_id: 'offline', path: '/offline/web', name: '离线网页' },
    ];
    projectsCache.set([{ id: 'project', title: '测试项目', workspaces }]);
    store.deviceInfo = Object.fromEntries(deviceStatuses.map(item => [item.device_id, item]));
    store.currentSessionId = 'tree-session';
    store.setWorkspaceBinding(workspaces, 'web');
    const show = vue.ref(true);
    const viewer = vue.ref(0);
    const opening = vue.shallowRef(null);
    let openSequence = 0;
    window.__treeOpen = target => { opening.value = { target, requestId: ++openSequence }; };
    window.__treeNewViewer = () => { opening.value = null; viewer.value++; };
    const app = vue.createApp({ setup() {
      provideSessionBus();
      // ChatView opens files through the selected viewer's explicit target.
      return () => show.value ? vue.h(Panel, {
        key: viewer.value, active: true, style: 'height:100%',
        openTarget: opening.value?.target, openTargetRequestId: opening.value?.requestId,
      }) : null;
    } });
    app.use(pinia); app.use(ElementPlus); app.use((await import("/src/i18n/index.ts")).i18n).mount('#fixture');
    window.__treeStore = store; window.__treeShow = show;
  }, createDeviceStatusFixture([
    { device_id: 'local', type: 'local' }, { device_id: 'remote', online: true }, { device_id: 'offline', online: false },
  ]).devices);
  const trigger = () => page.getByRole('button', { name: /^浏览工作空间：/ });
  const menu = () => page.getByRole('dialog', { name: '浏览工作空间', exact: true });
  const agent = () => page.evaluate(() => {
    const s = window.__treeStore;
    return { id: s.currentWorkspaceId, device: s.currentDeviceId, path: s.currentWorkspace,
      version: s.workspaceChoiceVersion, binding: s.currentWorkspaceBinding };
  });
  async function pick(path) {
    await trigger().click();
    await menu().getByRole('button').filter({ hasText: path }).click();
    await menu().waitFor({ state: 'hidden' });
  }
  async function rootIs(device, path) {
    await page.getByText(`root-${device}-${path.split('/').filter(Boolean).pop()}.txt`, { exact: true }).waitFor();
    await page.getByText(`${device}-file.txt`, { exact: true }).first().waitFor();
  }
  async function gitColoursHold(device, path) {
    const base = path.split('/').filter(Boolean).pop();
    const modified = page.locator('.wp-node.git-modified', { hasText: `${device}-file.txt` });
    const untracked = page.locator('.wp-node.git-untracked', { hasText: `root-${device}-${base}.txt` });
    await modified.waitFor();
    await untracked.waitFor();
  }
  await trigger().waitFor();
  assert.equal((await trigger().innerText()).replace(/\s+/g, ' ').trim(), '网页 · web');
  assert.equal(await page.getByRole('combobox').count(), 0, 'no separate device selector');
  await rootIs('local', '/work/web');
  await gitColoursHold('local', '/work/web');
  const initial = await agent();
  await trigger().hover();
  await page.getByRole('tooltip').filter({ hasText: '/work/web' }).waitFor();
  await page.mouse.move(1000, 680);
  await pick('/work/api'); await rootIs('local', '/work/api');
  await gitColoursHold('local', '/work/api');
  assert.deepEqual(await agent(), initial, 'same-device browse must not change Agent config');
  await pick('/remote/web'); await rootIs('remote', '/remote/web');
  await gitColoursHold('remote', '/remote/web');
  assert.deepEqual(await agent(), initial, 'cross-device browse must not change Agent config');
  await page.getByText('remote-file.txt', { exact: true }).click();
  const editor = () => page.locator('.cm-content[contenteditable="true"]');
  await editor().waitFor(); await editor().fill('UNSAVED REMOTE DRAFT');
  await pick('/work/api'); await rootIs('local', '/work/api');
  assert.equal(await editor().innerText(), 'UNSAVED REMOTE DRAFT', 'switching tree preserves editor draft');
  await trigger().click();
  assert.equal(await menu().getByRole('button').filter({ hasText: '/offline/web' }).isDisabled(), true);
  await menu().getByText('接口 · api', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await menu().waitFor({ state: 'hidden' });
  await trigger().focus(); await trigger().press('Enter');
  await menu().waitFor();
  await menu().getByRole('button').filter({ hasText: '/work/api' }).press('Escape');
  await menu().waitFor({ state: 'hidden' });
  // Repeated same Agent snapshot must not undo independent browsing.
  await page.evaluate(() => {
    const s = window.__treeStore;
    s.applyAgentWorkspace({ id: 'web', cwd: '/work/web', spaces: s.sessionWorkspaces.map(w => ({ id: w.id, device: w.device_id, cwd: w.path, ...(w.name ? { name: w.name } : {}) })) }, null);
  });
  await rootIs('local', '/work/api');
  // A live viewer keeps its chosen directory when the Agent changes location.
  await page.evaluate(() => window.__treeStore.applyAgentWorkspace({ id: 'api', cwd: '/work/api', spaces: window.__treeStore.sessionWorkspaces.map(w => ({ id: w.id, device: w.device_id, cwd: w.path, ...(w.name ? { name: w.name } : {}) })) }, null));
  await pick('/remote/web');
  await page.evaluate(() => window.__treeStore.applyAgentWorkspace({ id: 'web', cwd: '/work/web', spaces: window.__treeStore.sessionWorkspaces.map(w => ({ id: w.id, device: w.device_id, cwd: w.path, ...(w.name ? { name: w.name } : {}) })) }, null));
  assert.equal((await agent()).path, '/work/web');
  await rootIs('remote', '/remote/web');
  assert.equal(await editor().innerText(), 'UNSAVED REMOTE DRAFT');
  // Old in-flight tree responses cannot replace the newly selected root.
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const seen = new Promise(resolve => { started = resolve; });
  delayed = { path: '/work/api', gate, started };
  await pick('/work/api'); await waitForRequestSignal(seen, 'Delayed workspace request did not start');
  await pick('/remote/web'); await rootIs('remote', '/remote/web');
  const oldResponse = page.waitForResponse(r => r.url().endsWith('/api/files/list') && r.request().postDataJSON().path === '/work/api');
  release(); await (await oldResponse).finished();
  assert.equal(await page.getByText('STALE.txt', { exact: true }).count(), 0);
  // An explicit open selects the containing workspace, including same-device roots.
  await page.evaluate(() => window.__treeOpen({ deviceId: 'local', path: '/work/api/local-file.txt' }));
  await rootIs('local', '/work/api');
  await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent === 'local:/work/api/local-file.txt');
  assert.equal((await agent()).id, 'web');
  // Same-device tab reveal must return to the tab's own Workspace.
  await pick('/work/web'); await rootIs('local', '/work/web');
  await page.getByTitle('本机：/work/api/local-file.txt', { exact: true }).click({ button: 'right' });
  await page.getByText('在目录树定位', { exact: true }).click();
  await rootIs('local', '/work/api');
  // A file outside the declared roots retains its own device and actual parent.
  await page.evaluate(() => window.__treeOpen({ deviceId: 'remote', path: '/work/apix/remote-file.txt' }));
  await rootIs('remote', '/work/apix');
  assert.equal((await agent()).id, 'web');
  // A cancelled reveal must not retry against another device's identical root/path.
  const beforeShared = await page.evaluate(() => JSON.parse(JSON.stringify(window.__treeStore.sessionWorkspaces)));
  await page.evaluate(() => window.__treeStore.sessionWorkspaces.push(
    { id: 'shared-local', device_id: 'local', path: '/work/shared', name: '共享本机' },
    { id: 'shared-remote', device_id: 'remote', path: '/work/shared', name: '共享远端' },
  ));
  let releaseRoot, rootStarted;
  heldRoot = { gate: new Promise(resolve => { releaseRoot = resolve; }), started: () => rootStarted() };
  const rootSeen = new Promise(resolve => { rootStarted = resolve; });
  await page.evaluate(() => window.__treeOpen({ deviceId: 'local', path: '/work/shared/same.txt' }));
  await waitForRequestSignal(rootSeen, 'Local shared workspace request did not start');
  await page.getByTitle('本机：/work/shared/same.txt', { exact: true }).waitFor();
  await trigger().click();
  await menu().getByRole('button').filter({ hasText: '共享远端 · shared' }).click();
  await rootIs('remote', '/work/shared');
  assert.equal(await page.locator('.wp-node.selected').filter({ hasText: 'same.txt' }).count(), 0, 'local active tab must not highlight an identically named remote file');
  releaseRoot();
  await page.waitForLoadState('networkidle');
  assert.equal(await page.locator('.wp-node.selected').filter({ hasText: 'same.txt' }).count(), 0, 'old local reveal must not select the remote file');
  await page.getByTitle('本机：/work/shared/same.txt', { exact: true }).click();
  assert.equal(await page.locator('.wp-node.selected').filter({ hasText: 'same.txt' }).count(), 0, 'selecting a local tab must not highlight the remote file');
  heldRoot = null;
  await page.evaluate(workspaces => { window.__treeStore.sessionWorkspaces = workspaces; }, beforeShared);
  await pick('/work/api'); await rootIs('local', '/work/api');
  // Both panels follow theme tokens; selecting is usable after hover and keyboard dismissal.
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await trigger().hover();
    const tooltip = page.getByRole('tooltip').filter({ hasText: '/work/api' });
    await tooltip.waitFor();
    const expectedBackground = await page.evaluate(() => {
      const probe = document.createElement('div'); probe.style.background = 'var(--color-bg-primary)'; document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor; probe.remove(); return color;
    });
    assert.equal(await tooltip.evaluate(el => getComputedStyle(el).backgroundColor), expectedBackground);
    await trigger().click(); await menu().waitFor();
    await menu().getByText('接口 · api', { exact: true }).waitFor();
    assert.equal(await menu().evaluate(el => getComputedStyle(el.closest('.el-popover')).backgroundColor), expectedBackground);
    if (artifacts) await page.screenshot({ path: `${artifacts}/workspace-tree-${theme}-menu.png` });
    await page.keyboard.press('Escape'); await menu().waitFor({ state: 'hidden' });
    await page.mouse.move(1000, 680); await trigger().blur();
    if (artifacts) await page.screenshot({ path: `${artifacts}/workspace-tree-${theme}.png` });
  }
  // A live viewer retains its location while subsequent viewers start from
  // the current session's location, including same-id cwd changes.
  await page.evaluate(() => {
    const s = window.__treeStore;
    s.setWorkspaceBinding(s.sessionWorkspaces.map(w => w.id === 'web' ? { ...w, path: '/work/web/new' } : w), 'web');
  });
  assert.equal((await agent()).path, '/work/web/new');
  await rootIs('local', '/work/api');
  await pick('/remote/web'); await rootIs('remote', '/remote/web');
  await page.evaluate(() => {
    window.__treeStore.currentSessionId = 'next-session';
    window.__treeNewViewer();
  });
  await rootIs('local', '/work/web/new');
  // A removed option does not move the viewer. A new viewer without a
  // session location shows an empty root.
  await pick('/remote/web'); await rootIs('remote', '/remote/web');
  await page.evaluate(() => { window.__treeStore.sessionWorkspaces = window.__treeStore.sessionWorkspaces.filter(w => w.id !== 'remote'); });
  await rootIs('remote', '/remote/web');
  await trigger().click(); await menu().waitFor();
  assert.equal(await menu().getByRole('button').filter({ hasText: '/remote/web' }).count(), 0);
  await page.evaluate(() => {
    window.__treeStore.setWorkspaceBinding([], '');
    window.__treeNewViewer();
  });
  await page.getByText('当前为会话独立工作区（尚未解析出目录树）', { exact: true }).waitFor();
  assert.equal(await page.getByRole('combobox').count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  assert.ok(lists.some(r => r.device === 'local' && r.path === '/work/api'));
  console.log('workspaceTree.browser: PASS (workspace identity, one-way sync, same-device roots, drafts, stale responses, file reveal, session reset, empty/offline, git annotations, light/dark)');
} finally { await browser.close(); }
