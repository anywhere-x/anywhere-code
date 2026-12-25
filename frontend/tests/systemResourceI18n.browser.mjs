// Mounted product settings/sidebar/cards with read-only API fixtures; locale changes never reload the page.
import { checkResourceDiscoveryLayout } from './resourceDiscoveryLayoutChecks.browser.mjs';
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const owner = 'system-resource-i18n-fixture';
const connection = (id, name, kind = 'manual_remote') => ({ connection_id: id, owner_user_id: owner, name, kind, endpoint: `https://${id}.fixture.invalid`, deployment_id: `deployment-${id}`, product_id: `product-${id}`, connection_revision: '1', product_auth_version: '1', product_key_version: '1', state: 'active', credential_configured: true, configuration_sharing_allowed: kind === 'builtin_local', created_at: '', updated_at: '' });
const connections = [
  connection('builtin', '本地引擎', 'builtin_local'),
  connection('builtin-english', 'Local engine', 'builtin_local'),
  connection('custom-builtin', '我的自定义引擎', 'builtin_local'),
  connection('remote-chinese', '本地引擎'),
  connection('remote-english', 'Local engine'),
  connection('remote-device', 'Local device'),
];
const description = 'Built-in local file and execution environment';
const device = (id, name, extra = {}) => ({ id: `row-${id}`, device_id: id, name, description: 'Custom device description', type: 'http', enabled: true, base_url: extra.type === 'local' ? '' : `https://${id}.fixture.invalid`, config: { root_path: `/fixture/${id}` }, headers_configured: true, directory_permissions: { write: [], deny: [] }, created_at: '', updated_at: '', ...extra });
const devices = [
  device('local', 'Local device', { type: 'local', managed_by: 'builtin', description }),
  device('builtin-alias', 'Local device', { type: 'local', managed_by: 'builtin', description }),
  device('custom-local', '我的本机', { type: 'local', managed_by: 'builtin', description: '我的自定义描述' }),
  device('remote-device', 'Local device', { description }),
];
const calls = [], unexpected = [], errors = [];
const executablePath = process.env.CHROME_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].find(existsSync);
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/system-resource-i18n-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="app"></div></body></html>' }));
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    calls.push({ method: request.method(), path });
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    if (request.method() === 'GET' && path === '/api/engine-connections') return json({ connections });
    if (request.method() === 'GET' && path === '/api/devices') return json({ items: devices, default_device_id: 'local' });
    if (request.method() === 'GET' && isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, []);
    if (['GET', 'POST'].includes(request.method()) && path === '/api/devices/status') return json(createDeviceStatusFixture(devices.map(row => ({ device_id: row.device_id, type: row.type, online: true, root_path: row.config.root_path, capabilities: { directories: {} } }))));
    if (request.method() === 'POST' && path === '/api/engine-connections/device-host/selection') {
      return route.fulfill({ contentType: 'application/x-ndjson', body: '{"state":"error","code":"DEVICE_NOT_AVAILABLE","retryable":false}\n' });
    }
    unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 501, body: '{"error":"unexpected fixture request"}' });
  });
  await page.goto(`${origin}/system-resource-i18n-contract#/settings/engines`);
  await page.evaluate(async ({ owner, devices }) => {
    await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/node_modules/element-plus/dist/index.css')]);
    // Follow transformed dependency URLs to share the exact singleton refs used by mounted components.
    const dependency = async (path, fragment) => {
      const source = await (await fetch(path)).text();
      const url = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]).find(url => url.includes(fragment));
      if (!url) throw new Error(`Missing ${fragment} import in ${path}`);
      return { url, module: await import(url) };
    };
    const { createApp, h } = await import('/node_modules/.vite/deps/vue.js');
    const { default: Engines } = await import('/src/components/settings/EnginesSettings.vue');
    const { default: Devices } = await import('/src/components/settings/DevicesSettings.vue');
    const { default: EnginePicker } = await import('/src/components/chat/EnginePicker.vue');
    const { default: Changes } = await import('/src/components/chat/RunFileChangesCard.vue');
    const { createRouter, createWebHashHistory, RouterView } = (await dependency('/src/router/index.ts', 'vue-router')).module;
    const service = await dependency('/src/components/settings/EnginesSettings.vue', '/services/engineSelection.ts');
    (await dependency(service.url, '/utils/userScope.ts')).module.adoptUserScope(owner);
    const directory = service.module.ensureEngineDirectory();
    await directory.load();
    directory.select('builtin');
    const appModule = await dependency('/src/components/settings/DevicesSettings.vue', '/stores/app.ts');
    const { createPinia } = (await dependency(appModule.url, 'pinia.js')).module;
    const cache = (await dependency('/src/components/chat/RunFileChangesCard.vue', '/caches/devices.ts')).module;
    const { setLocale } = await import('/src/composables/useLocale.ts');
    setLocale('zh-CN');
    const router = createRouter({ history: createWebHashHistory(), routes: [{ path: '/settings/engines', component: Engines }, { path: '/settings/devices', component: Devices }] });
    const files = devices.map(row => ({ key: JSON.stringify([row.device_id, 'src/example.ts']), deviceId: row.device_id, path: 'src/example.ts', added: 1, removed: 0, edits: [{ key: `edit-${row.device_id}`, toolName: 'Edit', change: { device_id: row.device_id, path: 'src/example.ts', change: 'modified', added: 1, removed: 0, patch: '@@ -0,0 +1 @@\n+fixture', patch_truncated: false } }] }));
    const app = createApp({ render: () => h('div', { style: 'display:grid;grid-template-columns:260px minmax(0,1fr);gap:24px;padding:24px' }, [
      h('aside', { 'aria-label': 'Fixture sidebar' }, [h(EnginePicker), h('div', { style: 'margin-top:24px' }, [h(Changes, { files })])]),
      h('main', [h(RouterView)]),
    ]) });
    const pinia = createPinia();
    app.use(pinia); app.use((await import('/node_modules/.vite/deps/element-plus.js')).default);
    app.use((await import('/src/i18n/index.ts')).i18n); app.use(router);
    await router.isReady();
    await appModule.module.useAppStore(pinia).loadManagedDevices();
    app.mount('#app');
    window.__resourceI18n = { app, router, directory, cache, setLocale, marker: crypto.randomUUID() };
  }, { owner, devices });
  const marker = await page.evaluate(() => window.__resourceI18n.marker);
  const sidebar = page.getByRole('complementary', { name: 'Fixture sidebar' });
  const switcher = sidebar.getByRole('button', { name: /切换引擎|Switch Engine/ });
  const engineMenu = page.getByRole('dialog', { name: /选择Harness运行位置|Choose an Engine/ });
  const changes = sidebar.getByRole('region', { name: /(?:已修改 4 个文件|Edited 4 files)/ });
  const engineRecord = id => page.locator('main article').filter({ has: page.getByText(`https://${id}.fixture.invalid`, { exact: true }) });
  const deviceRecord = id => {
    const device = devices.find(item => item.device_id === id);
    return page.locator('main article').filter({ has: page.getByText(device.base_url || device.config.root_path, { exact: true }) });
  };
  const setLocale = locale => page.evaluate(locale => window.__resourceI18n.setLocale(locale), locale);
  const checkRawFacts = async () => {
    const facts = await page.evaluate(() => ({ bindings: window.__resourceI18n.cache.listBindingDevices(), picker: window.__resourceI18n.cache.listPickerDevices(), names: window.__resourceI18n.directory.items.value.map(item => item.name), marker: window.__resourceI18n.marker }));
    assert.equal(facts.marker, marker, 'language switching must not reload or remount the fixture');
    assert.deepEqual(facts.names, connections.map(item => item.name), 'engine directory retains persisted names');
    assert.deepEqual(facts.bindings.map(item => item.name), devices.map(item => item.name), 'binding names remain raw protocol facts');
    assert.deepEqual(facts.picker.map(item => item.name), devices.map(item => item.name), 'picker cache keeps raw names for reactive presentation');
  };
  for (const locale of ['zh-CN', 'en', 'zh-CN', 'en']) {
    await setLocale(locale);
    // engines.localName is the product's committed builtin label (此电脑 / This computer); the persisted
    // fixture name stays 本地引擎 so this asserts the live localized default, not a raw-name echo.
    const localEngine = locale === 'en' ? 'This computer' : '此电脑';
    const localDevice = locale === 'en' ? 'Local device' : '本地设备';
    await engineRecord('builtin').getByRole('heading', { name: localEngine, exact: true }).waitFor();
    await engineRecord('builtin-english').getByRole('heading', { name: localEngine, exact: true }).waitFor();
    await engineRecord('custom-builtin').getByRole('heading', { name: '我的自定义引擎', exact: true }).waitFor();
    for (const id of ['remote-chinese', 'remote-english', 'remote-device']) await engineRecord(id).getByRole('heading', { name: connections.find(item => item.connection_id === id).name, exact: true }).waitFor();
    assert.equal((await switcher.innerText()).trim(), localEngine);
    if (await switcher.getAttribute('aria-expanded') !== 'true') await switcher.click();
    await engineMenu.getByRole('button', { pressed: true }).getByText(localEngine, { exact: true }).waitFor();
    for (const id of ['remote-chinese', 'remote-english', 'remote-device']) {
      const endpoint = page.getByText(`https://${id}.fixture.invalid`, { exact: true });
      await engineMenu.getByRole('button').filter({ has: endpoint }).getByText(connections.find(item => item.connection_id === id).name, { exact: true }).waitFor();
    }
    await switcher.press('Escape');
    await engineMenu.waitFor({ state: 'hidden' });
    const groupPrefix = locale === 'en' ? 'Device: ' : '设备：';
    await changes.getByRole('region', { name: `${groupPrefix}${localDevice}`, exact: true }).first().waitFor();
    await changes.getByRole('region', { name: `${groupPrefix}我的本机`, exact: true }).waitFor();
    const more = changes.getByRole('button', { name: /显示另外|收起文件列表|Show .*files/ });
    if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
    await changes.getByRole('region', { name: `${groupPrefix}Local device`, exact: true }).last().waitFor();
    await checkRawFacts();
  }
  await page.screenshot({ path: '/tmp/system-resource-i18n-engines-en.png', fullPage: true });
  // Seed the home draft preference for this read-only locale test. Real selection is exercised by the engine workflow.
  await page.evaluate(() => window.__resourceI18n.directory.select('remote-chinese'));
  await setLocale('zh-CN');
  // The draft is now a manually named remote connection whose persisted name happens to be 本地引擎:
  // it must stay verbatim in both locales (only builtin_local defaults are localized).
  assert.equal((await switcher.innerText()).trim(), '本地引擎');
  await setLocale('en');
  assert.equal((await switcher.innerText()).trim(), '本地引擎');
  await page.evaluate(() => window.__resourceI18n.router.push('/settings/devices'));
  for (const locale of ['en', 'zh-CN', 'en']) {
    await setLocale(locale);
    const localDevice = locale === 'en' ? 'Local device' : '本地设备';
    const localDescription = locale === 'en' ? description : '内置本地文件与执行环境';
    for (const id of ['local', 'builtin-alias']) {
      await deviceRecord(id).getByRole('heading', { name: localDevice, exact: true }).waitFor();
      await deviceRecord(id).getByText(localDescription, { exact: true }).waitFor();
    }
    await deviceRecord('custom-local').getByRole('heading', { name: '我的本机', exact: true }).waitFor();
    await deviceRecord('custom-local').getByText('我的自定义描述', { exact: true }).waitFor();
    await deviceRecord('remote-device').getByRole('heading', { name: 'Local device', exact: true }).waitFor();
    await deviceRecord('remote-device').getByText(description, { exact: true }).waitFor();
    await checkRawFacts();
  }
  await page.screenshot({ path: '/tmp/system-resource-i18n-devices-en.png', fullPage: true });
  assert.deepEqual(unexpected, [], 'only isolated read-only fixture endpoints may be requested');
  assert.ok(calls.every(call => call.method === 'GET' || (call.method === 'POST' && ['/api/devices/status', '/api/engine-connections/device-host/selection'].includes(call.path))), 'only read-only endpoints may be called');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  await page.evaluate(() => window.__resourceI18n.app.unmount());
  await checkResourceDiscoveryLayout(browser, origin);
  console.log('PASS system resource i18n: live zh/en switching in engine settings/sidebar, device settings and file-change groups; custom and manual-remote labels preserved; protocol caches stay raw; no writes or reload');
} finally {
  await browser.close();
}
