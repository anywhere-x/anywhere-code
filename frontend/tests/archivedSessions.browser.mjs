import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { createEngineConnectionFixture } from './fixtures/engineContext.mjs';
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, 'CHAT_TEST_URL must identify this run’s isolated Vite');
const evidence = process.env.ARCHIVE_BROWSER_EVIDENCE;
if (evidence) await mkdir(evidence, { recursive: true });

const owner = 'local-user';
const connection = { ...createEngineConnectionFixture(owner), name: 'Local Engine' };
const remote = { ...connection, name: '归档远端引擎', connection_id: 'archive-remote', kind: 'manual_remote', endpoint: 'https://archive.fixture.invalid', configuration_sharing_allowed: false };
const session = (id, title, engine = connection, extra = {}) => ({
  id, title, binding_state: 'bound', owner_user_id: owner, connection_id: engine.connection_id,
  product_id: engine.product_id, engine_session_id: id, agent_id: 'main', group_name: null, project_path: null,
  pinned: 0, archived: 1, created_at: '2026-11-01T12:00:00Z', updated_at: '2026-11-02T13:00:00Z', ...extra,
});
const calls = [], unexpected = [], errors = [];
let rows = [session('s1', '归档s1'), session('s2', '归档s2'), session('s3', '归档s3', remote)];
let projects = [], loadFault = false;
let restore = {}, deletion = { deleted: [], missing: [], failed: [], engine_archive_failed: [] };
let releaseInitialRead;
const initialRead = new Promise(resolve => { releaseInitialRead = resolve; });

const browser = await chromium.launch({ headless: true });
let page;
try {
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 940, height: 740 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/b4-archive`, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <html lang="zh-CN"><head><style>body { background: var(--color-bg-primary) } #root { height: 100% }</style></head>
    <body><main class="settings-main" id="root"><div class="settings-content" id="archive"></div></main></body></html>` }));
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const method = request.method();
    calls.push({ path: url.pathname, method, query: Object.fromEntries(url.searchParams), body: method === 'GET' ? null : request.postDataJSON() });
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/engine-connections') return json({ connections: [connection, remote] });
    if (isSessionCatalogRequest(url.pathname)) {
      if (url.pathname === '/api/sessions' && url.searchParams.get('archived') === '1') {
        await initialRead;
        if (loadFault) return json({ code: 'INTERNAL_ERROR', error: 'fixture archive read failure', retryable: true }, 500);
      }
      return fulfillSessionCatalog(route, rows);
    }
    if (url.pathname === '/api/projects') return json({ items: projects });
    if (url.pathname === '/api/sessions/batch-update' && method === 'POST') {
      rows = rows.map(row => restore.updated?.includes(row.id) ? { ...row, archived: 0 } : row);
      return json(restore);
    }
    if (url.pathname === '/api/sessions/batch-delete' && method === 'POST') {
      rows = rows.filter(row => !deletion.deleted.includes(row.id));
      return json(deletion);
    }
    unexpected.push(`${method} ${url.pathname}`);
    return json({ code: 'UNEXPECTED_FIXTURE_API', error: `unexpected ${url.pathname}`, retryable: false }, 501);
  });
  await page.goto(`${origin}/b4-archive`);
  const mountArchive = () => page.evaluate(async ownerId => {
    await import('/src/styles/common.css');
    await import('/src/styles/theme/light.css');
    await import('/src/styles/theme/dark.css');
    await import('/src/components/settings/SettingsLayout.css');
    await import('/node_modules/element-plus/dist/index.css');
    const { createApp, h } = await import('/node_modules/.vite/deps/vue.js');
    const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
    const storeSource = await (await fetch('/src/stores/app.ts')).text();
    const { createPinia } = await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
    const { loadEngineContextFixture } = await import('/tests/fixtures/engineContext.ts');
    const directory = await loadEngineContextFixture(ownerId);
    if (directory.items.value.length !== 2) throw new Error(`Fixture engine directory did not load: ${JSON.stringify(directory.error.value)}`);
    const { setEngineColorPreference, engineIconColor } = await import('/src/stores/engineAppearance.ts');
    const remoteConnection = directory.items.value.find(item => item.kind === 'manual_remote');
    if (!setEngineColorPreference(remoteConnection, 'violet')) throw new Error('Could not set the fixture engine color');
    const { default: Archived } = await import('/src/views/ArchivedSessionsView.vue');
    const app = createApp({ render: () => h(Archived) });
    app.use(createPinia()).use(ElementPlus).use((await import('/src/i18n/index.ts')).i18n).mount('#archive');
    window.__archiveApp = app;
    return engineIconColor(remoteConnection);
  }, owner);
  const unmountArchive = () => page.evaluate(() => window.__archiveApp.unmount());
  const view = page.getByRole('main');
  const dialog = page.getByRole('dialog');
  const alert = message => view.getByRole('alert').filter({ hasText: message });
  const button = (label, within = view) => within.getByRole('button', { name: label, exact: true });
  const selectAll = (within = view) => within.getByRole('checkbox', { name: '全选', exact: true });
  const check = title => view.getByRole('checkbox', { name: `选择会话：${title}`, exact: true });
  const row = title => view.getByRole('listitem').filter({ has: page.getByText(title, { exact: true }) });
  const more = title => button(`更多操作 · ${title}`);
  const deleteItem = () => page.getByRole('menuitem', { name: '永久删除', exact: true });
  const writeCalls = suffix => calls.filter(call => call.path.endsWith(suffix));
  const noBatchActions = async (within = view) => {
    assert.equal(await button('恢复所选', within).count(), 0);
    assert.equal(await button('永久删除所选', within).count(), 0);
  };
  const capture = async name => {
    if (evidence) await page.screenshot({ path: join(evidence, `${name}.png`) });
  };

  await mountArchive();
  await view.getByRole('status').getByText('加载中…', { exact: true }).waitFor();
  releaseInitialRead();
  await view.getByRole('heading', { name: '归档会话' }).waitFor();
  const retention = view.getByText(/默认归档 7 天后自动清除/);
  await retention.waitFor();
  for (const { title } of rows) await row(title).waitFor();
  await view.getByRole('region', { name: '会话', exact: true }).waitFor();
  await noBatchActions();
  assert.equal(await button('永久删除').count(), 0);
  assert.equal(await deleteItem().count(), 0);

  // The same confirmation is used by the pointer and keyboard entry points.
  await more('归档s3').click();
  await deleteItem().waitFor();
  await retention.click();
  await deleteItem().waitFor({ state: 'hidden' });
  await more('归档s3').press('Enter');
  await deleteItem().waitFor();
  await page.keyboard.press('Escape');
  await deleteItem().waitFor({ state: 'hidden' });
  assert.equal(await more('归档s3').evaluate(element => document.activeElement === element), true);
  await more('归档s3').press('ArrowDown');
  await deleteItem().waitFor();
  assert.equal(await deleteItem().evaluate(element => document.activeElement === element), true);
  await page.keyboard.press('Tab');
  await deleteItem().waitFor({ state: 'hidden' });
  assert.equal(await check('归档s2').evaluate(element => document.activeElement === element), true);
  await more('归档s3').press('Space');
  await deleteItem().waitFor();
  await page.keyboard.press('Enter');
  await dialog.getByText(/无法恢复；不会删除设备上的文件/).waitFor();
  await button('取消', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await more('归档s3').evaluate(element => document.activeElement === element), true, 'cancel returns focus to the row');
  assert.equal(writeCalls('/batch-delete').length, 0);

  // A malformed receipt confirms no writes. A real partial receipt changes only confirmed IDs.
  await selectAll().check();
  await button('恢复所选').click();
  await alert('批量操作响应无效，无法确认操作结果').waitFor();
  for (const id of ['s1', 's2', 's3']) await row(`归档${id}`).waitFor();
  restore = { updated: ['s1'], archived: false, failed: ['s2', 's3'].map(id => ({ id, code: 'ENGINE_UNAVAILABLE' })) };
  await button('恢复所选').click();
  await page.getByText('已恢复 1 个会话', { exact: true }).waitFor();
  await alert('ENGINE_UNAVAILABLE').waitFor();
  assert.equal(await row('归档s1').count(), 0);
  assert.deepEqual(writeCalls('/batch-update').at(-1).body.ids.toSorted(), ['s1', 's2', 's3']);
  assert.equal(writeCalls('/batch-update').at(-1).body.archived, 0);

  deletion = { ...deletion, failed: [{ id: 's3', code: 'ARCHIVE_DELETE_DISABLED', message: 'Permanent archive deletion is disabled on this engine' }] };
  await more('归档s3').click();
  await deleteItem().click();
  await button('永久删除', dialog).click();
  await alert('ARCHIVE_DELETE_DISABLED').waitFor();
  assert.deepEqual(writeCalls('/batch-delete').at(-1).body, { ids: ['s3'] });
  await row('归档s3').waitFor();
  assert.equal(await check('归档s3').isChecked(), true);

  deletion = { ...deletion, deleted: ['s3'], failed: [{ id: 's2', code: 'ENGINE_UNAVAILABLE', message: 'retry' }] };
  await button('永久删除所选').click();
  await button('永久删除', dialog).click();
  await page.getByText('已永久删除 1 个会话', { exact: true }).waitFor();
  await row('归档s3').waitFor({ state: 'detached' });
  await row('归档s2').waitFor();
  assert.equal(await check('归档s2').isChecked(), true);
  assert.deepEqual(writeCalls('/batch-delete').at(-1).body.ids.toSorted(), ['s2', 's3']);
  await unmountArchive();

  const projectId = 'multi-project';
  const projectFields = { project_id: projectId, project_path: '/stale/path', engine_session_id: 'same-upstream-id' };
  const longTitle = '多目录归档 · 从早期工作区迁入的很长一段会话标题需要在窄栏保持单行截断';
  rows = [
    session('multi-session', longTitle, connection, projectFields),
    session('remote-session', '远端归档', remote, projectFields),
    session('legacy-session', '旧未绑定归档', connection, { ...projectFields, binding_state: 'legacy_unresolved', connection_id: null, product_id: null, engine_session_id: null }),
    session('unavailable-session', '旧远端归档', remote, { ...projectFields, connection_id: 'missing-engine' }),
    session('path-only', '仅路径归档', connection, { project_path: 'C:\\work\\path-only' }),
    session('ungrouped', '无项目归档'),
    session('other-account', '其他账号归档', connection, { owner_user_id: 'other-owner' }),
  ];
  projects = [{ id: projectId, owner_user_id: owner, title: '多目录项目', sort_order: 0, created_at: '', updated_at: '', workspaces: [{ id: 'one', path: '/work/one' }, { id: 'two', path: '/work/two' }] }];
  loadFault = true;
  const remoteColor = await mountArchive();
  await alert('fixture archive read failure').waitFor();
  loadFault = false;
  await alert('fixture archive read failure').getByRole('button').click();
  for (const fixtureRow of rows.filter(item => item.owner_user_id === owner)) await row(fixtureRow.title).waitFor();
  assert.equal(await row('其他账号归档').count(), 0);
  const engineFilter = view.getByRole('combobox', { name: '筛选引擎' });
  const search = view.getByRole('searchbox', { name: '搜索会话标题' });
  const groupToggle = button('按项目分组');
  assert.deepEqual((await engineFilter.locator('option').allTextContents()).toSorted(), ['所有引擎', '此电脑', remote.name, '不可用引擎 · missing-engine'].toSorted());
  const engineIcon = title => row(title).locator('svg[data-engine-kind]');
  for (const [title, kind, label] of [
    [longTitle, 'builtin_local', '此电脑'], ['远端归档', 'manual_remote', remote.name],
    ['旧远端归档', 'unknown', '不可用引擎 · missing-engine'], ['旧未绑定归档', 'unknown', '未归属历史 · 不可执行'],
  ]) {
    const mark = engineIcon(title);
    assert.equal(await mark.getAttribute('data-engine-kind'), kind);
    assert.equal(await mark.locator('.engine-icon-ring, .engine-icon-trace').count(), 0);
    assert.equal(await check(title).evaluate(input => document.getElementById(input.getAttribute('aria-describedby')).textContent.trim()), label);
    if (title === '旧未绑定归档') {
      await row(title).getByRole('status').getByText(label).waitFor();
    } else {
      assert.equal(await mark.evaluate(svg => svg.closest('[title]').title), label);
      assert.equal(await row(title).getByText(label, { exact: true }).isVisible(), false);
    }
  }
  assert.ok(remoteColor);
  assert.equal(await engineIcon('远端归档').evaluate(svg => getComputedStyle(svg).getPropertyValue('--engine-icon-color').trim()), remoteColor);

  const allReads = () => calls.filter(call => call.method === 'GET');
  assert.ok(allReads().some(call => call.path === '/api/projects'));
  assert.ok(allReads().filter(call => call.path === '/api/projects').every(call => call.query.connection_id === undefined));
  const archiveReads = allReads().filter(call => call.path === '/api/sessions' && call.query.archived === '1');
  assert.ok(archiveReads.length > 0);
  assert.ok(archiveReads.every(call => call.query.paging === 'cursor' && call.query.connection_id === undefined));

  const checkGeometry = async narrow => {
    const controls = await Promise.all([view.getByRole('search'), groupToggle, engineFilter].map(locator => locator.boundingBox()));
    const [searchBox, grouping, engine] = controls;
    assert.ok(controls.every(Boolean));
    assert.ok(Math.abs(searchBox.height - grouping.height) <= 1 && Math.abs(grouping.height - engine.height) <= 1, JSON.stringify(controls));
    const note = await retention.boundingBox();
    assert.ok(note.y + note.height < searchBox.y);
    if (narrow) assert.ok(searchBox.y + searchBox.height <= grouping.y);
    else assert.ok(searchBox.width > grouping.width + engine.width && Math.abs(searchBox.y - grouping.y) <= 1);
    const extents = await row(longTitle).evaluate((item, title) => {
      const titleNode = [...item.querySelectorAll('[title]')].find(element => element.title === title);
      return { clipped: titleNode.scrollWidth > titleNode.clientWidth, ellipsis: getComputedStyle(titleNode).textOverflow,
        rowWidth: item.clientWidth, scrollWidth: item.scrollWidth };
    }, longTitle);
    assert.ok(extents.scrollWidth <= extents.rowWidth + 1, JSON.stringify(extents));
    if (narrow) assert.ok(extents.clipped && extents.ellipsis === 'ellipsis');
    const rowBox = await row(longTitle).boundingBox();
    assert.ok(rowBox.height >= 46 && rowBox.height <= 52, `row height: ${rowBox.height}`);
    const parts = await Promise.all([check(longTitle), engineIcon(longTitle), row(longTitle).getByText(longTitle, { exact: true }),
      row(longTitle).locator('time'), button('恢复', row(longTitle)), more(longTitle)].map(locator => locator.boundingBox()));
    assert.ok(parts.every(Boolean));
    for (const [index, part] of parts.entries()) {
      assert.ok(part.x >= rowBox.x && part.x + part.width <= rowBox.x + rowBox.width);
      assert.ok(Math.abs(part.y + part.height / 2 - (rowBox.y + rowBox.height / 2)) < 2);
      if (index) assert.ok(parts[index - 1].x + parts[index - 1].width <= part.x + 1);
    }
    assert.equal(await view.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await button('恢复', row(longTitle)).evaluate(el => getComputedStyle(el).borderTopWidth), '0px');
  };

  await checkGeometry(false);
  if (evidence) {
    // Previous operations can leave transient page-wide toasts across component remounts.
    await page.getByText('已永久删除 1 个会话', { exact: true }).waitFor({ state: 'hidden' });
    await page.getByText('s2: ENGINE_UNAVAILABLE — retry', { exact: true }).waitFor({ state: 'hidden' });
  }
  await capture('archive-wide-light');
  await page.setViewportSize({ width: 368, height: 620 });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), theme === 'dark');
    await checkGeometry(true);
    await capture(`archive-narrow-${theme}`);
    await more(longTitle).click();
    const item = deleteItem();
    await item.waitFor();
    const box = await item.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height);
    assert.equal(await item.evaluate(el => {
      const sample = document.createElement('span');
      sample.style.color = 'var(--color-danger)';
      el.append(sample);
      const matches = getComputedStyle(el).color === getComputedStyle(sample).color;
      sample.remove();
      return matches;
    }), true);
    if (theme === 'dark') await capture('archive-narrow-dark-menu');
    await page.keyboard.press('Escape');
    await item.waitFor({ state: 'hidden' });
  }

  const callsBeforeFilters = calls.length;
  await check(longTitle).press('Space');
  await button('恢复所选').waitFor();
  assert.equal(await selectAll().evaluate(el => el.indeterminate), true);
  await engineFilter.selectOption(remote.connection_id);
  await row('远端归档').waitFor();
  for (const title of [longTitle, '旧未绑定归档', '旧远端归档']) await row(title).waitFor({ state: 'detached' });
  await noBatchActions();
  await engineFilter.selectOption('');
  assert.equal(await check(longTitle).isChecked(), true);
  await search.fill(' 远端归档 ');
  await row('旧远端归档').waitFor();
  await row(longTitle).waitFor({ state: 'detached' });
  await noBatchActions();
  await search.fill('无匹配夹具');
  await view.getByRole('status').getByText('没有匹配的归档会话').waitFor();
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  await row(longTitle).waitFor();

  await groupToggle.press('Enter');
  const project = view.getByRole('region', { name: '多目录项目' });
  const disclosure = button('多目录项目', project);
  const pathOnly = view.getByRole('region', { name: 'path-only' });
  const loose = view.getByRole('region', { name: '未分组' });
  await pathOnly.waitFor();
  await loose.waitFor();
  assert.equal(await project.getByText('多目录项目', { exact: true }).getAttribute('title'), '/work/one\n/work/two');
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  await noBatchActions();
  await disclosure.press('Space');
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
  assert.equal(await check(longTitle).isChecked(), true);
  await selectAll(project).check();
  for (const title of [longTitle, '远端归档', '旧未绑定归档', '旧远端归档']) assert.equal(await check(title).isChecked(), true);
  await button('path-only', pathOnly).press('Enter');
  assert.equal(await check('仅路径归档').isChecked(), false);
  await noBatchActions(pathOnly);
  await disclosure.click();
  await noBatchActions(project);
  await disclosure.press('Enter');
  await button('恢复所选', project).waitFor();
  await engineFilter.selectOption(remote.connection_id);
  await row('远端归档').waitFor();
  assert.equal(await selectAll(project).isChecked(), true);
  await engineFilter.selectOption('');
  await capture('archive-narrow-dark-selected');
  assert.equal(calls.length, callsBeforeFilters, 'view filters/grouping/selection do not reload the account catalog or select an engine');

  await engineFilter.selectOption(remote.connection_id);
  restore = { updated: [], archived: false, failed: [{ id: 'remote-session', code: 'ENGINE_UNAVAILABLE' }] };
  await button('恢复所选', project).press('Enter');
  await alert('ENGINE_UNAVAILABLE').waitFor();
  assert.deepEqual(writeCalls('/batch-update').at(-1).body, { ids: ['remote-session'], archived: 0 });
  assert.equal(await check('远端归档').isChecked(), true);
  await engineFilter.selectOption('');
  await button('平铺会话').press('Enter');
  await view.getByRole('region', { name: '会话', exact: true }).waitFor();
  assert.equal(await check(longTitle).isChecked(), true);

  restore = { updated: [], archived: false, failed: [{ id: 'legacy-session', code: 'ENGINE_LEGACY_UNRESOLVED' }] };
  await button('恢复', row('旧未绑定归档')).press('Enter');
  await alert('ENGINE_LEGACY_UNRESOLVED').waitFor();
  await row('旧未绑定归档').waitFor();
  assert.deepEqual(writeCalls('/batch-update').at(-1).body, { ids: ['legacy-session'], archived: 0 });
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log('PASS archived view: light/dark compact rows, engine descriptions, keyboard actions, scoped filters/selection, retry and permission/partial receipts');
} finally {
  releaseInitialRead();
  try { if (page) await closeFixturePage(page); }
  finally { await browser.close(); }
}
