// Actual product renderer + ConversationView, with isolated attachment responses only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=', 'base64');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1000, height: 1000 } });
  page.setDefaultTimeout(10000);
  const errors = [], unexpected = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/user-image-layout-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="app"></div><main class="skeleton-timeline" style="width:640px;overflow:visible;padding:12px;box-sizing:content-box"></main></body></html>' }));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/files/get') return route.fulfill({ contentType: 'image/png', body: image });
    if (path === '/api/files/batch-stat') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ results: [] }) });
    if (path === '/api/permission/presets') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ presets: [] }) });
    unexpected.push(path);
    return route.fulfill({ status: 501, body: '{}' });
  });
  await page.goto(`${origin}/user-image-layout-contract`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css'); await import('/src/styles/theme/light.css');
    await import('/src/components/chat/ChatSkeletonTimeline.vue');
    await import('/node_modules/element-plus/dist/index.css');
    const mainSource = await (await fetch('/src/main.ts')).text();
    const { createApp, ref } = await import(mainSource.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const { createPinia } = await import(mainSource.match(/from "([^"]*deps\/pinia.js[^"]*)"/)[1]);
    const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
    const { setAppContext, setRenderPinia } = await import(rendererSource.match(/from "([^"]*vueRender.ts[^"]*)"/)[1]);
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const { ConversationStore } = await import('/tests/fixtures/browserSkeleton.ts');
    const { ConversationView } = await import('/tests/fixtures/browserSkeleton.ts');
    const { installElementPlus } = await import('/src/elementPlus.ts');
    const { setModuleRecoveryAppContext } = await import('/src/utils/moduleRecoveryDialog.ts');
    const app = createApp({ render: () => null }); const pinia = createPinia(); app.use(pinia);
    app.use((await import('/src/i18n/index.ts')).i18n);
    app.config.globalProperties.$t = (await import('/src/composables/useLocale.ts')).t;
    setAppContext(app._context); setModuleRecoveryAppContext(app._context); setRenderPinia(pinia);
    installElementPlus(app);
    app.mount('#app');
    const photo = i => ({ device_id: 'fixture', path: `/tmp/image-${i}.png`, filename: `image-${i}.png`, mime_type: 'image/png' });
    const user = (key, text, attachments = []) => ({ key, kind: 'userMessage', rev: 1, text, attachments, requestId: key });
    const nodes = [
      user('plain', '这是普通文字消息。'),
      user('photo', '你这个Terminal标签我都没看懂怎么用呢？现在你看显示成这个样子了。', [photo(1)]),
      user('short', '短消息', [photo(2)]),
      user('multiple', '多图片与文件：请检查这份附件。', [...Array.from({ length: 9 }, (_, i) => photo(10 + i)), { device_id: 'fixture', path: '/tmp/check.txt', filename: 'check.txt', mime_type: 'text/plain' }]),
      user('image-only', '', [photo(30)]),
    ];
    const store = new ConversationStore('user-image-layout'); store.reconcile(nodes, { presentation: 'restore' });
    const view = new ConversationView({ store, host: { renderItem: (item, host) => renderContentItem(item, host, { sessionId: 'image-layout-fixture', editIntent: ref(null), onResend: () => {} }) } });
    const dispose = view.mount(document.querySelector('main'));
    window.__userLayout = { app, dispose };
  });
  await page.getByRole('img', { name: 'image-1.png', exact: true }).waitFor();
  const geometry = async width => {
    await page.locator('main').evaluate((el, value) => { el.style.width = `${value}px`; }, width);
    return page.evaluate(() => [...document.querySelectorAll('[data-hv="entry-row"][data-hv-kind="userMessage"]')].map(row => {
      const rect = el => { const r = el.getBoundingClientRect(); return { top: r.top, right: r.right, bottom: r.bottom, left: r.left, width: r.width }; };
      const bubble = rect(row.querySelector('.user-bubble'));
      const actions = row.querySelector('.user-msg-actions');
      const actionSlot = actions ? rect(actions).bottom - bubble.bottom : 0;
      return { key: row.dataset.hvKey, bubble, avatar: rect(row.querySelector('.user-avatar')), gallery: row.querySelector('.user-msg-images') ? rect(row.querySelector('.user-msg-images')) : null, items: [...row.querySelectorAll('.image-gallery-item')].map(rect), main: rect(row.querySelector('.user-msg-main')), row: rect(row), actionSlot, pin: row.querySelector('.user-msg-pin') ? getComputedStyle(row.querySelector('.user-msg-pin')).position : null };
    }));
  };
  for (const width of [640, 260]) {
    const rows = await geometry(width);
    for (const row of rows) {
      assert.ok(Math.abs(row.avatar.top - row.bubble.top - 10) < 1, `${width}/${row.key}: avatar must align to bubble with the existing 10px inset`);
      assert.ok(Math.abs(row.avatar.left - row.bubble.right - 12) < 1, `${width}/${row.key}: bubble/avatar gap remains 12px`);
      assert.ok(row.bubble.left >= row.main.left - 1 && row.avatar.right <= row.main.right + 1, `${width}/${row.key}: no horizontal overflow`);
      assert.equal(row.pin, 'absolute', 'message pins remain out of flow');
      if (row.gallery) {
        assert.ok(Math.abs(row.gallery.right - row.bubble.right) < 1, `${width}/${row.key}: gallery right must match bubble right`);
        assert.ok(row.gallery.bottom <= row.bubble.top - 3, `${width}/${row.key}: gallery stays above bubble`);
        assert.ok(row.items.every(item => item.left >= row.main.left - 1 && item.right <= row.gallery.right + 1), `${width}/${row.key}: wrapped images stay in column`);
      } else assert.ok(Math.abs(row.bubble.top - row.main.top - row.actionSlot) < 1, 'no-image bubble mirrors the action row reserve above its body');
    }
    const multiple = rows.find(row => row.key === 'multiple');
    assert.ok(new Set(multiple.items.map(item => item.top)).size > 1, 'multiple thumbnails wrap naturally');
    console.log(`PASS user image geometry at ${width}px:`, JSON.stringify(rows.map(row => ({ key: row.key, avatarInset: row.avatar.top - row.bubble.top, avatarGap: row.avatar.left - row.bubble.right, imageRightDelta: row.gallery ? row.gallery.right - row.bubble.right : null, imageRows: new Set(row.items.map(item => item.top)).size }))));
  }
  await page.locator('[data-hv-key="multiple"]').first().getByText('check.txt', { exact: true }).waitFor();
  const editable = page.locator('[data-hv="entry-row"][data-hv-key="photo"]');
  await editable.hover(); await editable.getByRole('button', { name: '编辑并重发', exact: true }).click();
  await editable.locator('.user-msg-edit-root.is-editing').waitFor();
  const editing = await editable.evaluate(row => ({ avatarHidden: getComputedStyle(row.querySelector('.user-avatar')).display === 'none', galleryMargin: getComputedStyle(row.querySelector('.user-msg-images')).marginRight, galleryRight: row.querySelector('.user-msg-images').getBoundingClientRect().right, mainRight: row.querySelector('.user-msg-main').getBoundingClientRect().right }));
  assert.equal(editing.avatarHidden, true); assert.equal(editing.galleryMargin, '0px');
  assert.ok(Math.abs(editing.galleryRight - editing.mainRight) < 1, 'editing drops the avatar reservation');
  await editable.getByRole('button', { name: '取消编辑', exact: true }).click();
  await page.locator('main').evaluate(el => { el.style.width = '640px'; });
  await editable.screenshot({ path: '/tmp/user-image-layout-after.png' });
  assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  await page.evaluate(() => { window.__userLayout.dispose(); window.__userLayout.app.unmount(); });
  console.log('PASS user image layout: plain/image/multiple/file chips/image-only/editing, real renderer and skeleton motion/pin wrappers');
} finally { await browser.close(); }
