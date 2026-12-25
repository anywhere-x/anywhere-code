// Product entry roots are rendered before the skeleton attaches their hosts to the timeline.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, 'CHAT_TEST_URL must point to an isolated Vite server');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/thinking-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="app"></div><div id="thinking" style="width:800px"></div></body></html>' }));
  await page.goto(`${origin}/thinking-contract`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css');
    await import('/src/styles/theme/light.css');
    await import('/src/components/chat/ChatSkeletonTimeline.vue');
    const source = await (await fetch('/src/main.ts')).text();
    const { createApp, nextTick } = await import(source.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const { createPinia } = await import(source.match(/from "([^"]*deps\/pinia.js[^"]*)"/)[1]);
    const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
    const { setAppContext, setRenderPinia, renderVueComponent } = await import(rendererSource.match(/from "([^"]*vueRender.ts[^"]*)"/)[1]);
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const { default: MarkdownRenderer } = await import('/src/components/chat/MarkdownRenderer.vue');
    const state = { key: 'thinking', kind: 'thinking', rev: 1, text: Array.from({ length: 160 }, (_, i) => `思考段落 ${i + 1}：检查长内容展开后仍能看到当前进度。`).join('\n\n'), streaming: true };
    const app = createApp({ render: () => null });
    const pinia = createPinia();
    app.use(pinia);
    app.use((await import('/src/i18n/index.ts')).i18n);
    app.directive('scan', (await import('/src/directives/scan.ts')).vScan);
    app.mount('#app');
    setAppContext(app._context);
    setRenderPinia(pinia);
    const host = document.createElement('div');
    const dispose = renderContentItem(state, host);
    document.querySelector('#thinking').append(host);
    await nextTick();
    window.thinkingFixture = { state, app, host, dispose, renderContentItem };

    // A real unmount while rich dependencies are loading must still cancel initialization.
    const cancelledHost = document.createElement('div');
    document.body.append(cancelledHost);
    const cancel = renderVueComponent(MarkdownRenderer, { content: '不应在卸载后渲染' }, cancelledHost);
    cancel();
    // Keep another renderer alive until the same dynamic imports finish, giving a deterministic barrier.
    const richHost = document.createElement('div');
    const disposeRich = renderVueComponent(MarkdownRenderer, { content: '富文本初始化完成' }, richHost);
    document.body.append(richHost);
    Object.assign(window.thinkingFixture, { cancelledHost, richHost, disposeRich });
  });
  const header = page.locator('.think-header');
  const content = page.locator('.think-content');
  await page.locator('.think-preview-clip').waitFor();
  assert.equal(await content.isVisible(), false, 'streaming thinking starts collapsed');
  await header.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.think-content');
    return el && el.clientHeight > 0 && el.textContent.includes('思考段落 160') && el.scrollTop > 0 && el.dataset.atBottom === 'true';
  });
  const tailIsVisible = () => page.evaluate(() => {
    const el = document.querySelector('.think-content');
    const bounds = el.getBoundingClientRect();
    const text = [...el.querySelectorAll('p')].filter(node => node.textContent.trim()).at(-1);
    if (!text) return false;
    const rect = text.getBoundingClientRect();
    return rect.top < bounds.bottom && rect.bottom > bounds.top && rect.height > 0;
  });
  assert.ok(await tailIsVisible(), 'expanded long thinking must show actual text at its pinned tail');
  console.log('PASS detached streaming thinking renders 160 paragraphs and opens at the visible tail');

  await header.click();
  await page.evaluate(() => {
    const f = window.thinkingFixture;
    f.state = { ...f.state, rev: 2, text: `${f.state.text}\n\n新增流式思考尾行` };
    f.dispose = f.renderContentItem(f.state, f.host);
  });
  await header.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.think-content');
    return el.textContent.includes('新增流式思考尾行') && el.dataset.atBottom === 'true';
  });
  assert.ok(await tailIsVisible());
  console.log('PASS collapsing and reopening catches up with appended thinking');

  await page.evaluate(() => {
    const f = window.thinkingFixture;
    f.state = { ...f.state, rev: 3, streaming: false };
    f.dispose = f.renderContentItem(f.state, f.host);
  });
  assert.ok(await content.isVisible(), 'stream completion preserves expanded state');
  await header.click();
  await header.click();
  await page.waitForFunction(() => document.querySelector('.think-content')?.textContent.includes('新增流式思考尾行'));
  assert.ok(await content.isVisible(), 'finished thinking remounts on reopening');
  console.log('PASS streaming-to-finished thinking remains readable after reopening');

  await page.waitForFunction(() => window.thinkingFixture.richHost.textContent.includes('富文本初始化完成'));
  assert.equal(await page.evaluate(() => window.thinkingFixture.cancelledHost.childElementCount), 0, 'unmount during lazy imports must not resurrect a renderer');
  console.log('PASS rich renderer initializes and an unmounted renderer stays disposed');
  await page.evaluate(() => {
    const f = window.thinkingFixture;
    f.dispose();
    f.disposeRich();
    f.app.unmount();
  });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
