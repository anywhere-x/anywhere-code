// Called by sendIntent.browser.mjs; only synthetic files and intercepted transports are used.
import assert from 'node:assert/strict';

export async function exerciseAttachmentRoundtrip(browser, origin) {
  const page = await browser.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(12000);
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=';
  const requests = [], reads = [], errors = [];
  let rejectImageRead = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/attachment-roundtrip`, route => route.fulfill({
    contentType: 'text/html', body: '<html><body><div id="composer"></div><div id="history"></div></body></html>',
  }));
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    if (url.pathname === '/api/files/get') {
      if (request.resourceType() === 'fetch') {
        reads.push({ deviceId: url.searchParams.get('deviceId'), path: url.searchParams.get('path') });
        if (rejectImageRead) return route.fulfill({ status: 403, body: 'fixture file unavailable' });
      }
      return route.fulfill({ contentType: 'image/png', body: Buffer.from(image, 'base64') });
    }
    if (url.pathname === '/api/sessions/chat') {
      requests.push(request.postDataJSON());
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'delivered' }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: [] }) });
  });
  try {
    await page.goto(`${origin}/attachment-roundtrip`);
    await page.evaluate(async image => {
      await import('/src/styles/common.css');
      await import('/src/styles/theme/light.css');
      await import('/src/components/chat/MessageTimeline.css');
      await import('/node_modules/element-plus/dist/index.css');
      const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
      const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
      const storeSource = await (await fetch('/src/stores/app.ts')).text();
      const { createPinia } = await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
      const { default: ChatInput } = await import('/src/components/chat/ChatInput.vue');
      const { renderContentItem } = await import('/src/view/renderers.ts');
      // Reuse the renderer's exact dependency URL. A shared Vite may have invalidated
      // vueRender with an HMR timestamp; importing its bare URL would initialize a
      // second singleton and leave the actual renderer without appContext/i18n.
      const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
      const vueRenderUrl = rendererSource.match(/from "([^"]*\/vueRender\.ts[^"]*)"/)?.[1];
      if (!vueRenderUrl) throw new Error('fixture could not resolve renderer app-context dependency');
      const { setRenderPinia, setAppContext } = await import(vueRenderUrl);
      const { projectEntries } = await import('/tests/fixtures/chatProjection.ts');
      const { chatViewPolicy } = await import('/src/view/timelinePolicy.ts');
      const { sessions } = await import('/src/api/index.ts');
      const { storedImagesToRequest, toGalleryItems } = await import('/src/types/userImages.ts');
      const stored = [{ id: 'initial', name: 'roundtrip.png', media_type: 'image/png', data: `data:image/png;base64,${image}` }];
      const state = window.__attachmentRoundtrip = { failures: [], sent: 0, app: null, dispose: null };
      const sourceText = '附件往返 [report (1).txt](file://remote/fixture/report%20%281%29.txt)';
      async function send(text, images) {
        try {
          const prepared = await storedImagesToRequest(images);
          await sessions.chat('attachment-fixture', { content: text, images: prepared });
          const version = ++state.sent;
          const node = projectEntries([{
            entry_key: `attachment-input-${version}`, kind: 'input.received', run_id: null,
            rev: version, seq: version, idx: 0, last_seq: version, step: 0,
            payload: { request_id: `attachment-request-${version}`, messages: [{
              role: 'user', content: text,
              attachments: prepared.map(() => ({ device_id: 'remote', path: '/fixture/roundtrip.png', filename: 'roundtrip.png', mime_type: 'image/png' })),
            }] },
          }], chatViewPolicy)[0];
          state.dispose?.();
          state.dispose = renderContentItem(node, document.getElementById('history'), {
            sessionId: 'attachment-fixture', editIntent: ref(null),
            onResend: (_requestId, content, attachments) => send(content, attachments.images),
          });
        } catch (error) { state.failures.push(error.message); }
      }
      const app = createApp({ setup: () => () => h(ChatInput, {
        modelText: sourceText, images: toGalleryItems(stored), clearOnSend: false,
        onSend: text => send(text, stored),
      }) });
      const pinia = createPinia();
      app.use(pinia); app.use(ElementPlus); app.use((await import('/src/i18n/index.ts')).i18n);
      setRenderPinia(pinia); setAppContext(app._context);
      state.app = app;
      app.mount('#composer');
      document.getElementById('composer').style = 'width:640px;padding:20px';
      document.getElementById('history').style = 'width:640px;padding:20px';
    }, image);
    const composer = page.locator('#composer'), history = page.locator('#history');
    await composer.getByRole('img', { name: 'roundtrip.png', exact: true }).waitFor();
    await composer.getByRole('button', { name: '发送 (Enter)', exact: true }).click();
    await history.getByRole('img', { name: 'roundtrip.png', exact: true }).waitFor();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].images[0].media_type, 'image/png');
    for (let round = 0; round < 2; round++) {
      await history.hover();
      await history.getByRole('button', { name: '编辑并重发', exact: true }).click();
      const inline = history.locator('.user-msg-edit-composer');
      await inline.getByRole('img', { name: 'roundtrip.png', exact: true }).waitFor();
      assert.equal(await inline.getByText('report (1).txt', { exact: true }).count(), 1);
      assert.equal((await inline.locator('.cm-content').innerText()).includes('roundtrip.png'), false);
      if (round === 0) {
        rejectImageRead = true;
        await inline.getByRole('button', { name: '发送 (Enter)', exact: true }).click();
        await page.waitForFunction(() => window.__attachmentRoundtrip.failures.length === 1);
        assert.equal(requests.length, 1, 'unavailable image bytes must not silently become a text-only resend');
        await inline.getByRole('img', { name: 'roundtrip.png', exact: true }).waitFor();
        rejectImageRead = false;
      }
      await inline.getByRole('button', { name: '发送 (Enter)', exact: true }).click();
      await page.waitForFunction(expected => window.__attachmentRoundtrip.sent === expected, round + 2);
      await history.locator('.user-msg-edit-composer').waitFor({ state: 'hidden' });
      await history.getByRole('img', { name: 'roundtrip.png', exact: true }).waitFor();
      assert.equal(await history.getByText('report (1).txt', { exact: true }).count(), 1);
      assert.equal(requests[round + 1].images.length, 1);
      assert.equal(requests[round + 1].images[0].media_type, 'image/png');
      assert.equal(requests[round + 1].images[0].data, `data:image/png;base64,${image}`);
      assert.ok(requests[round + 1].content.includes('[report (1).txt](file://remote/fixture/report%20%281%29.txt)'));
      assert.equal(requests[round + 1].content.includes('roundtrip.png'), false);
    }
    assert.deepEqual(reads, Array.from({ length: 3 }, () => ({ deviceId: 'remote', path: '/fixture/roundtrip.png' })));
    assert.deepEqual(errors, []);
    await page.evaluate(() => { window.__attachmentRoundtrip.dispose?.(); window.__attachmentRoundtrip.app.unmount(); });
  } catch (error) {
    const state = await page.evaluate(() => ({
      failures: window.__attachmentRoundtrip?.failures,
      sent: window.__attachmentRoundtrip?.sent,
      history: document.getElementById('history')?.innerHTML,
      composer: document.getElementById('composer')?.innerText,
    }));
    console.error('attachmentRoundtrip diagnostic', JSON.stringify({ state, errors, requests, reads }));
    throw error;
  } finally { await page.close(); }
}
