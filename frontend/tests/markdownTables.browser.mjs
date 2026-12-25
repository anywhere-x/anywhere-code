import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startBrowserSourceServer } from './browserSourceServer.mjs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const testUrl = process.env.CHAT_TEST_URL;
assert.ok(testUrl, 'CHAT_TEST_URL must explicitly name the isolated browser fixture port');
const parsedTestUrl = new URL(testUrl);
assert.equal(parsedTestUrl.protocol, 'http:');
assert.ok(['127.0.0.1', 'localhost'].includes(parsedTestUrl.hostname));
assert.ok(parsedTestUrl.port && Number(parsedTestUrl.port) !== 9001 && Number(parsedTestUrl.port) !== 9002);
const origin = `http://127.0.0.1:${parsedTestUrl.port}`;
let fixture;
let browser;
try {
fixture = await startBrowserSourceServer({ port: Number(parsedTestUrl.port) });
browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/markdown-table-fixture`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' }));
  const unexpected = [];
  let releaseMissingStat;
  const missingStatGate = new Promise(resolve => { releaseMissingStat = resolve; });
  const missingStatRequested = page.waitForRequest(request => request.url().endsWith('/api/files/batch-stat')
    && request.postDataJSON().locations.some(location => location.path === '/fixture/gone.vue'));
  await page.route(`${origin}/api/**`, async route => {
    if (new URL(route.request().url()).pathname === '/api/files/batch-stat') {
      const { locations } = route.request().postDataJSON();
      if (locations.some(location => location.path === '/fixture/gone.vue')) await missingStatGate;
      const results = locations.map(location => location.path === '/fixture/gone.vue'
        ? { location, error: { code: 'RESOURCE_NOT_FOUND', message: 'File missing', retryable: false } }
        : { location, stat: { type: 'file', size: 32 } });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ results }) });
    }
    unexpected.push(route.request().url());
    return route.fulfill({ status: 501, contentType: 'application/json', body: '{"error":"unexpected Markdown layout request"}' });
  });
  await page.goto(`${origin}/markdown-table-fixture`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css');
    await import('/src/styles/theme/light.css');
    await import('/src/styles/theme/dark.css');
    const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
    const Component = (await import('/src/components/chat/MarkdownRenderer.vue')).default;
    const content = ref('| Name | Count |\n| --- | --- |\n| Alpha | 12 |\n| Beta | 23 |');
    const plain = ref(false);
    const { provideSessionBus, SESSION_BUS_EVENTS } = await import('/src/composables/useSessionBus.ts');
    const opened = [];
    const app = createApp({ setup() {
      provideSessionBus().on(SESSION_BUS_EVENTS.openFile, target => opened.push(target));
      return () => h(Component, { key: plain.value, content: content.value, plain: plain.value });
    } });
    app.mount('#root');
    window.tableFixture = { app, content, plain, opened };
  });
  await page.getByRole('cell', { name: 'Alpha', exact: true }).waitFor();
  const table = page.getByRole('table');
  await table.hover();
  const copy = page.getByRole('button', { name: 'copy', exact: true });
  await copy.click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /Name,Count[\s\S]*Alpha,12/);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'download', exact: true }).click();
  assert.match((await downloadPromise).suggestedFilename(), /^table.*\.csv$/);
  await page.getByRole('button', { name: 'fullscreen', exact: true }).click();
  assert.equal(await page.getByRole('table').count(), 2);
  await page.getByRole('button', { name: 'close', exact: true }).click();
  assert.equal(await page.getByRole('table').count(), 1);
  // 全屏弹窗挂在 document.body 下、组件树之外：克隆进来的文件链接必须仍然吃到产品样式
  // （图标 1em、与首行文字对齐、链接主题色）并且点击走 openFile 路由，而不是死链接或裸 href 导航。
  await page.evaluate(() => { window.tableFixture.content.value = '| \u6587\u4ef6 |\n| --- |\n| [a.vue](file://local/fixture/a.vue) |\n| [missing.vue](file://local/fixture/gone.vue) |'; });
  await page.getByRole('link', { name: 'a.vue', exact: true }).waitFor();
  await missingStatRequested;
  await page.getByRole('table').hover();
  await page.getByRole('button', { name: 'fullscreen', exact: true }).click();
  assert.equal(await page.getByRole('table').count(), 2);
  releaseMissingStat();
  const missing = page.locator('#root').getByRole('link', { name: 'missing.vue', exact: true, disabled: true });
  await missing.waitFor();
  assert.equal(await missing.getAttribute('tabindex'), '-1');
  const dialogLink = page.locator('.md-dialog-wrap a.md-inline-file-link[data-path="/fixture/a.vue"]');
  await dialogLink.waitFor();
  await page.waitForFunction(() => {
    const icon = document.querySelector('.md-dialog-wrap a.md-inline-file-link .md-inline-link-icon');
    const label = document.querySelector('.md-dialog-wrap a.md-inline-file-link .md-inline-link-text');
    if (!icon || !label?.firstChild) return false;
    const iconRect = icon.getBoundingClientRect();
    const range = document.createRange();
    range.setStart(label.firstChild, 0); range.setEnd(label.firstChild, 1);
    const first = range.getBoundingClientRect();
    // \u56fe\u6807\u7ea6\u675f\u5728 1em \u5185\u4e14\u4e0e\u9996\u884c\u6587\u5b57\u540c\u4e00\u884c\uff08\u4e0a\u4e0b\u91cd\u53e0\uff09
    return iconRect.height <= Math.ceil(parseFloat(getComputedStyle(label).fontSize)) + 1
      && iconRect.top < first.bottom && iconRect.bottom > first.top;
  });
  const dialogColor = await dialogLink.evaluate(link => getComputedStyle(link).color);
  assert.ok(/rgb/i.test(dialogColor) && dialogColor !== 'rgb(0, 0, 255)', `dialog link uses the product primary color, got ${dialogColor}`);
  // \u70b9\u51fb\u8def\u7531\uff1a\u4e8b\u4ef6\u88ab\u4ea7\u54c1\u63a5\u7ba1\u540e\u4e0d\u5f97\u53d1\u751f\u88f8\u5bfc\u822a\uff08\u5730\u5740\u680f\u4e0d\u53d8\uff09
  const urlBefore = page.url();
  await dialogLink.click();
  const target = { deviceId: 'local', path: '/fixture/a.vue', isDir: false };
  assert.deepEqual(await page.evaluate(() => window.tableFixture.opened), [target]);
  await dialogLink.press('Enter');
  const dialogMissing = page.locator('.md-dialog-wrap').getByRole('link', { name: 'missing.vue', exact: true, disabled: true });
  await dialogMissing.waitFor();
  assert.equal(await dialogMissing.getAttribute('tabindex'), '-1');
  await dialogMissing.press('Enter');
  assert.deepEqual(await page.evaluate(() => window.tableFixture.opened), [target, target]);
  assert.equal(page.url(), urlBefore, 'dialog file link never navigates the page');
  await page.getByRole('button', { name: 'close', exact: true }).click();
  assert.equal(await page.getByRole('table').count(), 1);
  await page.evaluate(() => window.tableFixture.content.value += '\n\nNext paragraph');
  await page.getByText('Next paragraph', { exact: true }).waitFor();
  await page.getByRole('table').hover();
  assert.equal(await page.getByRole('button', { name: 'fullscreen', exact: true }).count(), 1, 'streaming commit does not duplicate toolbar controls');
  // Exercise the actual renderer and table layout: file icons stay on the first text
  // line, short references move together, and long paths can wrap without overflow.
  const longLabel = 'frontend/src/views/HomeView.vue:178';
  for (const plain of [false, true]) {
    for (const theme of ['light', 'dark']) {
      for (const fontSize of [13, 18]) {
        await page.evaluate(({ plain, theme, fontSize, longLabel }) => {
          document.documentElement.classList.toggle('dark', theme === 'dark');
          const root = document.querySelector('#root');
          root.style.fontSize = `${fontSize}px`;
          root.style.setProperty('--md-font-size', `${fontSize}px`);
          root.style.setProperty('--md-table-font-size', `${fontSize}px`);
          window.tableFixture.plain.value = plain;
          window.tableFixture.content.value = `| 文件 |\n| --- |\n| [${longLabel}](file://local/fixture/HomeView.vue:178) |\n\n[VeryLongUnbrokenFilenameWithNoSeparatorsAtAll.vue](file://local/fixture/long.vue)\n\n[中文目录/含有空格的文件 名称.vue](file://local/fixture/chinese.vue)\n\n[unknown.vue](/fixture/unknown.vue)\n\n前面的文字 [a.vue](file://local/fixture/a.vue) 后面的文字`;
        }, { plain, theme, fontSize, longLabel });
        await page.getByRole('cell', { name: longLabel, exact: true }).waitFor();
        assert.equal(await page.locator('.md-inline-file-link.is-static').count(), plain ? 5 : 0);
        assert.equal(await page.locator('a.md-inline-file-link').count(), plain ? 0 : 4);
        assert.equal(await page.locator('.md-inline-file-link.is-unavailable').count(), plain ? 0 : 1);
        for (const width of [90, 180, 260, 480]) {
          const layout = await page.evaluate(async width => {
            const root = document.querySelector('#root');
            root.style.width = `${width}px`;
            await new Promise(requestAnimationFrame);
            const links = [...root.querySelectorAll('.md-inline-file-link')].map(link => {
              const label = link.querySelector('.md-inline-link-text');
              const icon = link.querySelector('.md-inline-link-icon').getBoundingClientRect();
              const range = document.createRange();
              range.setStart(label.firstChild, 0); range.setEnd(label.firstChild, 1);
              const first = range.getBoundingClientRect();
              range.setStart(label.firstChild, label.firstChild.length - 1); range.setEnd(label.firstChild, label.firstChild.length);
              const last = range.getBoundingClientRect();
              const bounds = link.getBoundingClientRect();
              let proseTop = null;
              if (link.previousSibling?.nodeType === Node.TEXT_NODE) {
                range.setStart(link.previousSibling, 0); range.setEnd(link.previousSibling, 1);
                proseTop = range.getBoundingClientRect().top;
              }
              return { text: label.textContent, fontSize: getComputedStyle(label).fontSize, firstTop: first.top, firstBottom: first.bottom, lastTop: last.top, proseTop,
                iconTop: icon.top, iconBottom: icon.bottom, left: bounds.left, right: bounds.right, width: bounds.width,
                parentWidth: link.parentElement.clientWidth };
            });
            return { links, rootLeft: root.getBoundingClientRect().left, rootRight: root.getBoundingClientRect().right,
              overflow: root.scrollWidth > root.clientWidth + 1 };
          }, width);
          const scenario = JSON.stringify({ plain, theme, fontSize, width });
          assert.equal(layout.links.length, 5, scenario);
          assert.equal(layout.overflow, false, `file references fit their container: ${scenario}`);
          for (const link of layout.links) {
            assert.equal(link.fontSize, `${fontSize}px`, `font-size scenario is applied: ${scenario}`);
            assert.ok(link.iconTop < link.firstBottom && link.iconBottom > link.firstTop, `icon shares the first text line: ${JSON.stringify(link)} ${scenario}`);
            assert.ok(link.left >= layout.rootLeft - 1 && link.right <= layout.rootRight + 1, `reference stays within the container: ${scenario}`);
            assert.ok(link.width <= link.parentWidth + 1, `reference fits its table cell or paragraph: ${scenario}`);
          }
          if (width === 90) {
            assert.ok(layout.links[0].lastTop > layout.links[0].firstTop, `table path wraps internally: ${scenario}`);
            assert.ok(layout.links[1].lastTop > layout.links[1].firstTop, `unbroken filename wraps internally: ${scenario}`);
          }
          const short = layout.links.at(-1);
          assert.ok(Math.abs(short.lastTop - short.firstTop) < 1, `short filename stays intact: ${scenario}`);
          if (width === 480) {
            assert.notEqual(short.proseTop, null, scenario);
            assert.ok(Math.abs(short.firstTop - short.proseTop) < 1, `file label aligns with surrounding prose: ${scenario}`);
          }
        }
      }
    }
  }
  await page.evaluate(() => { window.tableFixture.app.unmount(); });
  assert.equal(await page.getByRole('button', { name: 'fullscreen', exact: true }).count(), 0);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log('PASS host MarkdownRenderer table: hover controls, clipboard, CSV download, fullscreen (dialog file links styled, aligned and never navigating), content update and unmount; file icon/text grouping and internal wrapping in tables/prose, 90–480px, light/dark, 13/18px, interactive/static/unavailable links.');
} finally { await browser?.close(); await fixture?.close(); }
