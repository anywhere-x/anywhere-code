// Real built ChatView and LoginView; isolated fixture server, no production data.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const child = spawn(process.execPath, [fileURLToPath(new URL('./engineConnections.fixture-server.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'] });
let browser;
const origin = await new Promise((resolve, reject) => {
  let output = '';
  const timer = setTimeout(() => reject(new Error('Fixture startup timed out')), 10000);
  child.once('error', reject);
  child.stdout.on('data', chunk => { output += String(chunk); const found = output.match(/ENGINE_FIXTURE_URL=(http:\/\/127\.0\.0\.1:\d+)/); if (found) { clearTimeout(timer); resolve(found[1]); } });
});
const control = async body => {
  const response = await fetch(origin + '/__fixture/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(response.status, 200); return response.json();
};
async function pendingTimeline(name = 'timeline') {
  const deadline = Date.now() + 15000;
  for (;;) {
    if ((await control({})).pending[name] > 0) return;
    if (Date.now() >= deadline) throw new Error('Timeline request was not started');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
  for (const [locale, message] of [
    ['zh-CN', '暂时无法打开会话，请稍后重试'],
    ['en-US', 'Unable to open the session right now. Please try again later.'],
  ]) {
    const page = await browser.newPage({ locale }); page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/sessions/metadata?id=missing-cold-session', route => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'fixture private error', code: 'SESSION_NOT_FOUND' }) }));
    await page.goto(origin + '/#/chat/missing-cold-session');
    await page.waitForURL('**/#/');
    await page.getByRole('heading', { name: 'Anywhere', exact: true }).waitFor();
    await page.getByTestId('btn-settings').waitFor();
    assert.equal(await page.getByText(message, { exact: true }).count(), 1);
    assert.equal(await page.locator('.engines-settings, .timeline-read-error').count(), 0);
    assert.deepEqual(errors, []);
    console.log('PASS failed cold deep link mounts the normal home page with one ' + locale + ' toast');
    await page.close();
  }
  for (const outcome of ['success', 'rejected', 'engine-auth', 'local-401']) {
    const fail = outcome !== 'success';
    await control({ hold: 'timeline', timelineFailure: fail, timelineAuthFailure: outcome === 'engine-auth', timelineLoginFailure: outcome === 'local-401' });
    const page = await browser.newPage({ locale: 'zh-CN' }); page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/#/chat/local-history');
    await pendingTimeline();
    const mask = page.getByRole('status').filter({ hasText: /载入会话|加载会话|加载中|Loading the session/ });
    await mask.waitFor({ state: 'visible' }).catch(async error => {
      console.error(JSON.stringify({ fixtureUrl: page.url(), fixtureBody: (await page.locator('body').innerText()).slice(0, 2000), pageErrors: errors }));
      throw error;
    });
    await control({ release: 'timeline' });
    await mask.waitFor({ state: 'hidden' });
    assert(!page.url().includes('/login'), 'a timeline read must not trigger sign-out');
    assert(page.url().includes('/chat/local-history'), 'a failed first screen must remain on the current session page');
    if (fail) {
      const toast = page.getByText('暂时无法打开会话，请稍后重试', { exact: true });
      await toast.waitFor();
      assert.equal(await toast.count(), 1, 'the opening failure is notified once despite repeated reactive reads');
      assert.equal(await page.locator('.timeline-read-error, .stream-disconnected-mask, .engines-settings').count(), 0, 'opening failure adds no error panel or retry UI');
    }
    if (outcome === 'local-401') {
      await page.getByTestId('btn-settings').waitFor();
      assert.equal(await page.getByText('此桌面登录方式不可用，请使用 Web 入口登录', { exact: true }).count(), 0);
      await control({ timelineFailure: false, timelineLoginFailure: false });
      await page.reload();
      await page.getByTestId('btn-settings').waitFor();
      assert(page.url().includes('/chat/local-history'), 'local mode stays usable after the failed request recovers');
    }
    assert.deepEqual(errors, []);
    console.log('PASS first screen delayed ' + outcome + ' clears loading without signing out');
    await page.close();
  }
  await control({ timelineFailure: false, timelineAuthFailure: false, timelineLoginFailure: false });
  {
    await control({ hold: 'list:builtin' });
    const page = await browser.newPage({ locale: 'zh-CN' }); page.setDefaultTimeout(15000);
    const checkpoint = (await control({})).requests.length;
    const firstTimeline = page.waitForResponse(response => response.url().endsWith('/api/sessions/timeline/read'));
    try {
      await page.goto(origin + '/#/chat/local-history');
      await firstTimeline;
      await pendingTimeline('list:builtin');
      await page.getByTestId('btn-settings').waitFor();
      await page.getByRole('status').filter({ hasText: /载入会话|加载会话|加载中|Loading the session/ }).waitFor({ state: 'hidden' });
      const audit = (await control({})).requests.slice(checkpoint);
      assert.equal(audit.filter(item => item.path === '/api/sessions/metadata' && item.query.id === 'local-history').length, 1);
      console.log('PASS chat ownership and first screen do not wait for a blocked sidebar directory page');
    } finally { await control({ release: 'list:builtin' }); await page.close(); }
  }
  {
    const page = await browser.newPage({ locale: 'zh-CN' }); page.setDefaultTimeout(15000);
    await page.goto(origin + '/#/chat/local-history');
    await page.getByRole('status').filter({ hasText: /载入会话|加载会话|加载中|Loading the session/ }).waitFor({ state: 'hidden' });
    await page.getByTestId('btn-settings').waitFor();
    assert(!page.url().includes('/login'));
    console.log('PASS first screen immediate success'); await page.close();
  }
  {
    await control({ hold: 'timeline:local-history' });
    await control({ hold: 'timeline:a-history' });
    const page = await browser.newPage({ locale: 'zh-CN' }); page.setDefaultTimeout(15000);
    await page.goto(origin + '/#/chat/local-history');
    await pendingTimeline('timeline:local-history');
    const mask = page.getByRole('status').filter({ hasText: /载入会话|加载会话|加载中|Loading the session/ });
    await mask.waitFor({ state: 'visible' });
    await page.evaluate(() => { location.hash = '#/chat/a-history'; });
    await pendingTimeline('timeline:a-history');
    await control({ release: 'timeline:local-history' });
    assert.equal(await mask.isVisible(), true, 'old session completion cannot dismiss the new session loading mask');
    await control({ release: 'timeline:a-history' });
    await mask.waitFor({ state: 'hidden' });
    assert(page.url().includes('/chat/a-history'));
    console.log('PASS switching sessions discards the old wait and finishes only the current first screen');
    await page.close();
  }
  {
    // Reproduce the desktop-only trigger: three cached historical process tabs,
    // with the terminal dock selected. The desktop KV, not production storage, owns this fixture.
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const session = 'local-history', agent = 'same-agent-id';
      const ids = ['old-1', 'old-2', 'old-3'];
      const kv = {
        ['terminal.tabs.engine-browser-fixture.' + session]: JSON.stringify({
          activeId: `process:${session}:${agent}:old-1`,
          order: ids.map(id => `process:${session}:${agent}:${id}`),
          processes: ids.map(id => ({ process: { agent_id: agent, process_id: id, device_id: 'local' }, label: 'Old fixture ' + id })),
        }),
        ['anywhere.chat.side-dock.' + session + '.activeTab']: 'terminal',
      };
      window.fixtureDesktopKv = kv;
      window.anywhereDesktop = {
        platform: 'darwin', getFullscreen: async () => false, onFullscreenChanged() {}, onNotifyClicked() {},
        storageGet: key => kv[key] ?? null,
        storageSet: (key, value) => { kv[key] = value; return { status: 'persisted' }; },
        storageRemove: key => { delete kv[key]; return { status: 'persisted' }; },
      };
    });
    const checkpoint = (await control({})).requests.length;
    await page.goto(origin + '/#/chat/local-history');
    await page.getByTestId('btn-settings').waitFor();
    await page.getByRole('status').filter({ hasText: /载入会话|加载会话|加载中|Loading the session/ }).waitFor({ state: 'hidden' });
    const logs = async () => (await control({})).requests.slice(checkpoint).filter(item => item.path === '/api/sessions/processes/log');
    assert.equal(await page.getByRole('button', { name: '查看任务日志', exact: true }).count(), 0, 'ChatView must not restore the disabled historical log entry');
    assert.equal(await page.getByRole('tab', { name: /Old fixture/ }).count(), 0, 'ChatView must not restore cached process tabs');
    assert.equal((await logs()).length, 0, 'ChatView cannot subscribe cached process logs');
    const switchedChat = page.waitForResponse(response => response.url().endsWith('/api/sessions/timeline/read') && response.request().postDataJSON()?.session_id === 'a-history');
    await page.evaluate(() => { location.hash = '#/chat/a-history'; });
    await switchedChat;
    await page.evaluate(() => { location.hash = '#/chat/local-history'; });
    await page.getByRole('status').filter({ hasText: /载入会话|加载会话|加载中|Loading the session/ }).waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('tab', { name: /Old fixture/ }).count(), 0);
    assert.equal((await logs()).length, 0, 'reopening ChatView cannot subscribe cached process logs');
    assert(!page.url().includes('/login'));
    assert.deepEqual(errors, []);
    console.log('PASS ChatView ignores cached historical process tabs and never subscribes their logs');

    // Keep the component capability covered separately: ChatView deliberately disables this entry.
    // The module host uses the dev server; every API still belongs to the isolated fixture server.
    const moduleOrigin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
    await page.route('**/terminal-restore-fixture', route => route.fulfill({ contentType: 'text/html', body: '<div id="root" style="height:700px"></div>' }));
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      // This proxy belongs to the Vite module host, not the departing built ChatView's SSE reconnects.
      if (url.origin !== moduleOrigin || !url.pathname.startsWith('/api/')) return route.continue();
      const response = await route.fetch({ url: origin + url.pathname + url.search });
      await route.fulfill({ response });
    });
    await page.goto(moduleOrigin + '/terminal-restore-fixture');
    const moduleFailures = [];
    page.on('requestfailed', request => moduleFailures.push({ url: request.url(), failure: request.failure() }));
    page.on('response', response => { if (response.status() >= 400) moduleFailures.push({ url: response.url(), status: response.status() }); });
    await page.evaluate(async () => {
      const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
      const { i18n } = await import('/src/i18n/index.ts');
      const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
      const { adoptUserScope } = await import('/src/utils/userScope.ts');
      const { appStorage } = await import('/src/utils/appStorage.ts');
      const { default: TerminalPanel } = await import('/src/components/chat/TerminalPanel.vue');
      await import('/src/styles/common.css');
      await import('/node_modules/element-plus/dist/index.css');
      adoptUserScope('engine-browser-fixture');
      const layout = JSON.parse(appStorage.getItem('terminal.tabs.engine-browser-fixture.local-history') ?? '{}');
      if (layout.processes?.length !== 3) throw new Error('Standalone terminal fixture must supply its three owner-scoped process tabs');
      window.fixtureSession = ref('local-history');
      window.fixtureTerminalApp = createApp({ setup: () => () => h(TerminalPanel, { sessionId: window.fixtureSession.value, devices: [], active: true }) });
      window.fixtureTerminalApp.use(ElementPlus).use(i18n).mount('#root');
    }).catch(error => { console.error({ moduleFailures }); throw error; });
    const view = page.getByRole('button', { name: '查看任务日志', exact: true });
    await view.waitFor();
    await page.getByRole('tab', { name: /Old fixture old-3/ }).waitFor();
    assert.equal((await logs()).length, 0, 'restoring cached process tabs cannot open any log SSE');
    await view.click();
    await page.getByRole('tab', { name: /Old fixture old-1/ }).waitFor({ state: 'detached' });
    assert.deepEqual((await logs()).map(item => item.body.process_id), ['old-1'], 'only the explicitly selected process opens a stream');
    await view.waitFor();
    assert(!page.url().includes('/login'), 'missing historical process cannot sign out the product user');
    assert.deepEqual(await page.evaluate(() => JSON.parse(window.fixtureDesktopKv['terminal.tabs.engine-browser-fixture.local-history']).processes.map(item => item.process.process_id)), ['old-2', 'old-3']);
    await page.evaluate(async () => { window.fixtureSession.value = 'a-history'; await (await import('/node_modules/.vite/deps/vue.js')).nextTick(); });
    await view.waitFor({ state: 'hidden' });
    await page.evaluate(() => { window.fixtureSession.value = 'local-history'; });
    await page.getByRole('tab', { name: /Old fixture old-2/ }).waitFor();
    await view.waitFor();
    assert.equal(await page.getByRole('tab', { name: /Old fixture old-1/ }).count(), 0, 'missing process stays removed when the conversation is reopened');
    assert.equal((await logs()).length, 1, 'reopening the conversation cannot auto-subscribe the remaining cached tabs');
    assert.deepEqual(errors, []);
    console.log('PASS desktop restored process tabs require explicit observation; missing tasks clear layout without sign-out');
    await page.evaluate(() => window.fixtureTerminalApp.unmount());
    await page.unrouteAll({ behavior: 'wait' });
    await page.close();
  }
  await control({ authRequired: false });
  {
    // The login page is a reserved entry: with the product running as the local user it returns to the app.
    const page = await browser.newPage({ locale: 'zh-CN' }); page.setDefaultTimeout(15000);
    await page.goto(origin + '/#/login');
    await page.waitForURL('**/#/');
    await page.getByTestId('btn-settings').waitFor();
    assert.equal(await page.getByText('登录功能暂未开放，当前以本机用户身份使用。', { exact: true }).count(), 0);
    console.log('PASS the reserved login page returns a locally identified user to the app');
    await page.close();
  }
  {
    // A deployment that authenticates and has no session lands on the reserved login page.
    await control({ authRequired: true });
    const page = await browser.newPage({ locale: 'zh-CN' }); page.setDefaultTimeout(15000);
    await page.goto(origin + '/#/');
    await page.waitForURL('**/#/login');
    await page.getByText('登录功能暂未开放，当前以本机用户身份使用。', { exact: true }).waitFor();
    console.log('PASS an unauthenticated session reaches the reserved login page');
    await page.close();
  }
} finally {
  await browser?.close(); child.kill('SIGTERM'); await once(child, 'exit');
}
