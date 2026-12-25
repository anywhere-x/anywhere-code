import assert from 'node:assert/strict';
import { checkSidebarTitleScroll } from './sidebarTitleScrollChecks.browser.mjs';
import { createEngineConnectionFixture } from './fixtures/engineContext.mjs';
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { closeFixturePage } from './fixtures/browserPage.mjs';

export async function openUngroupedSessions(page) {
  await page.getByText('项目', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^(按项目分组|平铺会话)$/ }).count(), 0);
  assert.equal(await page.getByRole('combobox', { name: '筛选引擎', exact: true }).count(), 0);
  const disclosure = page.getByRole('button', { name: /^(查看全部|收起) · 未分组$/ });
  await disclosure.waitFor();
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  await disclosure.click();
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
  return disclosure;
}

// Uses real Sidebar handlers/store and isolated API records. Called by sessionStatus.browser.mjs.
export async function checkSidebarSessionActions(browser, origin) {
  await checkSidebarTitleScroll(browser, origin);
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 900, height: 850 }, reducedMotion: 'reduce' });
  const connection = createEngineConnectionFixture('sidebar-actions-fixture');
  const title = '悬停前后标题不重排的长会话标题 · Long session title';
  const initial = { id: 'session-actions', owner_user_id: connection.owner_user_id, binding_state: 'bound', connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: 'engine-session-actions', agent_id: 'main', title, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: '2026-11-13T10:00:00Z', updated_at: '2026-11-13T10:00:00Z' };
  let records = [{ ...initial }], failPin = false, holdPin = false, releasePin;
  let markPinHeld;
  const pinHeld = new Promise(resolve => { markPinHeld = resolve; });
  let offline = false;
  const writes = [], unexpected = [], errors = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.route(`${origin}/sidebar-actions-fixture`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>' }));
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (!path.startsWith('/api/')) return route.continue();
      const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (path === '/api/engine-connections') return json({ connections: [connection] });
      if (path === '/api/sessions/batch-update') {
        const body = request.postDataJSON(); writes.push(body);
        assert.deepEqual(body, { ids: [initial.id], archived: 0 });
        records = records.map(row => row.id === initial.id ? { ...row, archived: 0 } : row);
        return json({ updated: body.ids, archived: false, failed: [] });
      }
      if (path === '/api/sessions/remove-reference') {
        const body = request.postDataJSON(); writes.push(body);
        assert.deepEqual(body, { id: initial.id, removal_confirmation_id: 'offline-attempt' });
        records = records.filter(row => row.id !== body.id);
        return json({ id: body.id, removed_side_chat_ids: [] });
      }
      if (path === '/api/sessions/update') {
        assert.equal(request.method(), 'POST');
        const body = request.postDataJSON(); writes.push(body);
        assert.equal(body.id, initial.id, 'writes keep the original product session identity');
        assert.ok(Object.keys(body).every(key => ['id', 'pinned', 'title', 'archived'].includes(key)), 'no new action or routing overrides');
        if (offline && body.archived) return json({ error: 'Engine unavailable', code: 'ENGINE_UNAVAILABLE', removal_confirmation_id: 'offline-attempt' }, 502);
        if ('pinned' in body && holdPin) await new Promise(resolve => { releasePin = resolve; markPinHeld(); });
        if ('pinned' in body && failPin) return json({ error: 'Fixture pin failed', code: 'WRITE_FAILED' }, 503);
        records = records.map(row => row.id === body.id ? { ...row, ...body } : row);
        return json('archived' in body ? { id: body.id, updated: true, archived: Boolean(body.archived), engine_archived: true } : { id: body.id, updated: true });
      }
      if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, records.filter(row => !row.archived));
      if (path === '/api/projects' || path === '/api/devices') return json({ items: [] });
      if (path === '/api/devices/status' && request.method() === 'POST') return json(createDeviceStatusFixture([]));
      if (path === '/api/sessions/status') return json({ items: [], server_time: new Date().toISOString() });
      unexpected.push(`${request.method()} ${path}`);
      return json({ error: 'Unexpected request' }, 501);
    });
    await page.goto(`${origin}/sidebar-actions-fixture`);
    await page.evaluate(async () => {
      const elementStyles = document.createElement('link');
      elementStyles.rel = 'stylesheet';
      const stylesReady = new Promise((resolve, reject) => {
        elementStyles.onload = resolve;
        elementStyles.onerror = () => reject(new Error('Element Plus fixture stylesheet failed to load'));
      });
      elementStyles.href = '/node_modules/element-plus/dist/index.css';
      document.head.append(elementStyles);
      await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'), stylesReady]);
      const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
      const { default: Sidebar } = await import('/src/components/sidebar/Sidebar.vue');
      const source = await (await fetch('/src/stores/app.ts')).text();
      const piniaUrl = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]).find(url => url.includes('pinia.js'));
      const { createPinia } = await import(piniaUrl);
      const { createRouter, createMemoryHistory } = await import('/node_modules/.vite/deps/vue-router.js');
      const { installElementPlus } = await import('/src/elementPlus.ts');
      const { adoptUserScope, userScopeOwner } = await import('/src/utils/userScope.ts');
      const { setLocale } = await import('/src/composables/useLocale.ts');
      const { useAppStore } = await import('/src/stores/app.ts');
      adoptUserScope('sidebar-actions-fixture'); setLocale('zh-CN');
      await (await import('/src/services/engineSelection.ts')).loadEngineDirectory();
      const sidebarMounted = ref(true);
      const app = createApp({ render: () => sidebarMounted.value ? h(Sidebar) : null });
      const pinia = createPinia();
      app.use(pinia); installElementPlus(app); app.use((await import('/src/i18n/index.ts')).i18n);
      const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { render: () => null } }] });
      app.use(router); await router.isReady();
      const store = useAppStore(pinia);
      store.currentSessionId = 'keep-current-session';
      await store.loadSessions();
      app.mount('#root');
      window.__sidebarActions = { app, store, setLocale, sidebarMounted, userScopeOwner };
    });
    const ungrouped = await openUngroupedSessions(page);
    // Exercise the installed service, including themes, wrapping and dismissal.
    let windowLightSurface;
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 340, height: 720 });
    for (const dark of [false, true]) {
      await page.evaluate(dark => {
        document.documentElement.classList.toggle('dark', dark);
        const message = window.__sidebarActions.app.config.globalProperties.$message;
        for (const type of ['success', 'info', 'warning', 'error']) {
          message[type]({ message: type === 'error' ? 'error-' + 'x'.repeat(100) : type, duration: 0 });
        }
      }, dark);
      const alerts = page.getByRole('alert');
      await alerts.nth(3).waitFor();
      const surfaces = await alerts.evaluateAll(items => items.map(item => {
        const style = getComputedStyle(item);
        return { background: style.backgroundColor, radius: style.borderRadius, shadow: style.boxShadow,
          wraps: item.scrollWidth <= item.clientWidth && item.offsetWidth <= innerWidth - 32 };
      }));
      assert.equal(new Set(surfaces.map(item => item.background)).size, 1, 'all message types share a neutral surface');
      assert.ok(surfaces.every(item => item.wraps && item.radius === '12px' && item.shadow !== 'none'));
      if (!dark) windowLightSurface = surfaces[0].background;
      else assert.notEqual(surfaces[0].background, windowLightSurface);
      for (let i = 4; i > 0; i--) {
        await alerts.last().locator('.el-message__closeBtn').click();
        await page.waitForFunction(count => document.querySelectorAll('[role="alert"]').length === count, i - 1);
      }
    }
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    await page.setViewportSize(viewport);
    const row = () => page.locator('.session-item').filter({ has: page.locator('.session-title', { hasText: records[0].title }) });
    const action = (name, currentTitle = records[0].title) => row().getByRole('button', { name: `${name} · ${currentTitle}`, exact: true });
    await row().waitFor();
    assert.equal(await row().getByRole('button').count(), 4, 'selection and exactly three supported actions');
    const geometry = () => row().evaluate(element => {
      const rect = selector => { const r = element.querySelector(selector).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right }; };
      const actions = element.querySelector('.session-actions');
      const row = element.getBoundingClientRect();
      const background = getComputedStyle(actions).backgroundColor;
      return { row: { x: row.x, y: row.y, width: row.width, height: row.height, right: row.right }, select: rect('.session-select'), icon: rect('svg.engine-run-icon'), title: rect('.session-title'), time: rect('.session-time'), actions: rect('.session-actions'), opacity: getComputedStyle(actions).opacity, pointer: getComputedStyle(actions).pointerEvents, position: getComputedStyle(actions).position, background, fade: getComputedStyle(actions, '::before').backgroundImage, actionSizes: [...actions.querySelectorAll('button')].map(button => ({ width: button.getBoundingClientRect().width, height: button.getBoundingClientRect().height })) };
    });
    for (const theme of ['light', 'dark']) for (const width of [200, 280, 360]) {
      await page.evaluate(({ theme, width }) => { document.documentElement.setAttribute('data-theme', theme); document.documentElement.style.setProperty('--sidebar-width', `${width}px`); }, { theme, width });
      await page.mouse.click(700, 700);
      const before = await geometry();
      assert.equal(before.opacity, '0'); assert.equal(before.pointer, 'none');
      assert.equal(before.position, 'absolute', 'hidden actions never reserve title layout space');
      assert.ok(before.row.right - before.select.right <= 12, 'normal selection content reaches the row padding without an empty action column');
      assert.ok(before.icon.width > 0 && before.icon.right <= before.title.x, 'the engine icon fits before the title');
      await row().hover();
      const hovered = await geometry();
      assert.equal(hovered.opacity, '1'); assert.equal(hovered.pointer, 'auto');
      for (const field of ['row', 'select', 'icon', 'title', 'time']) assert.deepEqual(hovered[field], before[field], `${theme}/${width}: ${field} does not reflow on hover`);
      assert.ok(hovered.actions.right <= hovered.row.right && hovered.actions.x >= hovered.row.x);
      assert.ok(hovered.fade.includes('linear-gradient'), 'the action backing fades over the title edge');
      assert.notEqual(hovered.background, 'rgba(0, 0, 0, 0)', 'underlying title text does not bleed through the buttons');
      assert.ok(hovered.actionSizes.every(size => size.width >= 22 && size.height >= 22));
      await page.mouse.click(700, 700);
      await row().locator('.session-select').focus();
      assert.equal((await geometry()).opacity, '1', 'keyboard focus reveals the same actions without hover');
      await page.keyboard.press('Tab');
      assert.equal(await action('置顶会话').evaluate(button => button === document.activeElement), true, 'Tab reaches the direct pin button');
      await page.keyboard.press('Tab');
      assert.equal(await action('重命名').evaluate(button => button === document.activeElement), true);
      await page.keyboard.press('Tab');
      assert.equal(await action('归档').evaluate(button => button === document.activeElement), true);
    }
    await page.evaluate(() => window.__sidebarActions.setLocale('en'));
    await action('Pin session').waitFor();
    for (const label of ['Pin session', 'Rename', 'Archive']) assert.equal(await action(label).getAttribute('title'), label);
    await page.evaluate(() => window.__sidebarActions.setLocale('zh-CN'));
    // A failed pending pin keeps the original metadata and selection; retry uses the same action/API.
    failPin = true; holdPin = true;
    await row().hover(); await action('置顶会话').click();
    await page.waitForFunction(() => document.querySelector('.session-actions button')?.disabled);
    await pinHeld;
    assert.equal(writes.length, 1);
    holdPin = false; releasePin();
    await page.getByText('Fixture pin failed', { exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector('.session-actions button')?.disabled);
    assert.equal(await action('置顶会话').getAttribute('aria-pressed'), 'false');
    failPin = false;
    await action('置顶会话').click();
    await action('取消置顶').waitFor();
    assert.deepEqual(writes.at(-1), { id: initial.id, pinned: 1 });
    const pinned = page.getByRole('region', { name: '置顶', exact: true });
    await pinned.locator('.session-title').filter({ hasText: title }).waitFor();
    assert.equal(await row().count(), 1, 'the pinned row appears only in the pinned region');
    const pinnedBox = await pinned.boundingBox(), projectsBox = await page.getByText('项目', { exact: true }).boundingBox();
    assert.ok(pinnedBox.y + pinnedBox.height <= projectsBox.y, 'pinned sessions appear above the project list');
    await row().hover(); await action('取消置顶').click();
    await action('置顶会话').waitFor();
    assert.deepEqual(writes.at(-1), { id: initial.id, pinned: 0 });
    assert.equal(await pinned.count(), 0);
    assert.equal(await ungrouped.getAttribute('aria-expanded'), 'true', 'unpin returns the row to the open ungrouped section');
    await row().hover(); await action('重命名').click();
    const prompt = page.getByRole('dialog'); await prompt.waitFor();
    // The same-account dialog can stay open after the sidebar flyout unmounts.
    await page.evaluate(() => { window.__sidebarActions.sidebarMounted.value = false; });
    await page.locator('.sidebar').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.__sidebarActions.userScopeOwner()), connection.owner_user_id);
    assert.equal(writes.some(body => 'title' in body), false);
    const renamedTitle = 'Renamed directly';
    await prompt.getByRole('textbox').fill(renamedTitle);
    const [renameResponse] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/update'
        && response.request().postDataJSON().title === renamedTitle),
      prompt.getByRole('button', { name: '保存', exact: true }).click(),
    ]);
    assert.ok(renameResponse.ok(), 'same-account confirmation commits after sidebar unmount');
    assert.deepEqual(writes.at(-1), { id: initial.id, title: renamedTitle });
    await page.evaluate(() => { window.__sidebarActions.sidebarMounted.value = true; });
    await page.locator('.session-title').filter({ hasText: renamedTitle }).waitFor();
    assert.equal(await page.evaluate(() => window.__sidebarActions.store.currentSessionId), 'keep-current-session', 'pin/unpin/rename never select the row');
    await page.evaluate(async () => {
      const { onSessionResourcesClosed } = await import('/src/utils/sessionResourceLifecycle.ts');
      onSessionResourcesClosed(() => { throw new Error('Fixture local cleanup failed'); });
    });
    await row().hover(); await action('归档').click();
    await page.locator('.session-item').waitFor({ state: 'hidden' });
    assert.deepEqual(writes.at(-1), { id: initial.id, archived: 1 });
    assert.equal(await page.evaluate(() => window.__sidebarActions.store.currentSessionId), 'keep-current-session', 'archive does not select another conversation');
    await page.getByText('已归档的聊天', { exact: true }).waitFor({ timeout: 3000 });
    assert.equal(await page.getByText(/本地面板清理未完成|Fixture local cleanup failed/).count(), 0);
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    await page.locator('.session-title').filter({ hasText: renamedTitle }).waitFor();
    assert.deepEqual(writes.at(-1), { ids: [initial.id], archived: 0 });
    await page.getByRole('button', { name: '撤销', exact: true }).waitFor({ state: 'detached' });
    offline = true;
    await row().hover(); await action('归档').click();
    const warning = page.getByRole('dialog');
    await warning.getByText(/远端任务可能仍在运行/).waitFor({ timeout: 3000 });
    assert.match(await warning.innerText(), /无法恢复/);
    await warning.getByRole('button', { name: '取消', exact: true }).click();
    await warning.waitFor({ state: 'hidden' });
    assert.equal(await row().count(), 1);
    assert.equal(writes.some(body => body.removal_confirmation_id), false);
    await row().hover(); await action('归档').click();
    await warning.getByRole('button', { name: '仅从产品移除', exact: true }).click();
    await page.locator('.session-item').waitFor({ state: 'detached' });
    await page.evaluate(() => window.__sidebarActions.store.loadSessions(true));
    assert.equal(await page.locator('.session-item').count(), 0);
    assert.equal(await page.getByRole('button', { name: '撤销', exact: true }).count(), 0);
    assert.equal(writes.filter(body => body.removal_confirmation_id).length, 1);
    assert.equal(writes.some(body => 'deleted' in body || 'delete' in body), false);
    assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
    await page.evaluate(() => window.__sidebarActions.app.unmount());
    console.log('PASS sidebar actions: ungrouped disclosure and pinned placement, hover/Tab and stable icon/title/time geometry, bilingual labels, pin failure/retry, unpin, rename, archive, undo and offline removal');
  } finally { await closeFixturePage(page); }
}
