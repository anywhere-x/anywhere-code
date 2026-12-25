// Source-only headless UI regression. Every business request belongs to this fixture.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { startBrowserSourceServer } from './browserSourceServer.mjs';
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { observationItem, observationOpening } from './fixtures/sessionObservation.mjs';

assert.ok(process.env.CHAT_TEST_URL, 'CHAT_TEST_URL must explicitly name this run\'s isolated source-server port');
const requested = new URL(process.env.CHAT_TEST_URL);
assert.ok(requested.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(requested.hostname) && requested.port, 'CHAT_TEST_URL must use loopback HTTP with an explicit port');
assert.ok(!requested.username && !requested.password && requested.pathname === '/' && !requested.search && !requested.hash, 'CHAT_TEST_URL must be a plain loopback origin');
const port = Number(requested.port);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535 && ![9001, 9002].includes(port), 'CHAT_TEST_URL must not use product ports 9001/9002');
// The owned fixture server binds IPv4 loopback; localhost is normalized before comparison.
requested.hostname = '127.0.0.1';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const server = await startBrowserSourceServer({ port });
const origin = server.origin;
const calls = [], unexpected = [], errors = [], files = new Map();
let browser, page, streamingOpening;
try {
  assert.equal(origin, requested.origin, 'the owned strict-port server must match the explicit test origin');
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1000, height: 850 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) {
      unexpected.push(request.url());
      return route.abort('blockedbyclient');
    }
    if (url.pathname === '/annotation-fixture') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><main style="width:760px;margin:24px auto"><h1>Browser annotation UI fixture</h1><div id="composer"></div><div id="history"></div></main></body></html>' });
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const body = request.method() === 'GET' ? null : request.postDataJSON();
    calls.push({ path: url.pathname, method: request.method(), body });
    if (streamingOpening && url.pathname === '/api/sessions/timeline/read' && request.method() === 'POST'
      && body?.session_id === streamingOpening.snapshot.session_id && body.agent_id === streamingOpening.snapshot.agent_id
      && body.before === undefined && body.run_id === undefined) {
      return route.fulfill({ json: streamingOpening });
    }
    if (url.pathname === '/api/permission/presets' && request.method() === 'POST') return route.fulfill({ json: { presets: [] } });
    if (url.pathname === '/api/files/batch-stat' && request.method() === 'POST') return route.fulfill({ json: { results: (body?.locations ?? []).map(location => ({ location, stat: { type: 'file', size: 100 } })) } });
    if (url.pathname === '/api/sessions/chat' && request.method() === 'POST') {
      for (const image of body.images || []) {
        const bytes = Buffer.from(image.data.replace(/^data:[^,]*,/, ''), 'base64');
        const basename = createHash('sha256').update(bytes).digest('hex') + '.png';
        files.set('/fixture/media/' + basename, bytes);
      }
      return route.fulfill({ json: { status: 'delivered', reply_id: 'annotation-fixture-reply' } });
    }
    if (url.pathname === '/api/files/get' && request.method() === 'GET' && url.searchParams.get('deviceId') === 'fixture-device' && files.has(url.searchParams.get('path'))) {
      return route.fulfill({ contentType: 'image/png', body: files.get(url.searchParams.get('path')) });
    }
    unexpected.push({ path: url.pathname, method: request.method() });
    return route.fulfill({ status: 501, json: { code: 'UNEXPECTED_FIXTURE_API' } });
  });
  await page.goto(origin + '/annotation-fixture');
  await page.evaluate(async () => {
    await import('/src/styles/common.css');
    await import('/src/styles/theme/light.css');
    await import('/src/styles/theme/dark.css');
    await import('/src/components/chat/MessageTimeline.css');
    await import('/node_modules/element-plus/dist/index.css');
    const { createApp, h, ref, watch, nextTick, Teleport } = await import('/node_modules/.vite/deps/vue.js');
    const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
    const storeSource = await (await fetch('/src/stores/app.ts')).text();
    const { createPinia } = await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
    const { i18n } = await import('/src/i18n/index.ts');
    const { adoptUserScope } = await import('/src/utils/userScope.ts');
    adoptUserScope('browser-annotation-ui-fixture');
    i18n.global.locale.value = 'zh-CN';
    const { default: ChatInput } = await import('/src/components/chat/ChatInput.vue');
    const { usePendingUserImages } = await import('/src/composables/usePendingUserImages.ts');
    const { annotationToken, retainAnnotationImages, prepareAnnotationRequest } = await import('/src/utils/browserAnnotations.ts');
    const { provideSessionBus, SESSION_BUS_EVENTS } = await import('/src/composables/useSessionBus.ts');
    const { encodeAnnotationToken } = await import('/src/utils/annotationToken.ts');
    const { storedImagesToRequest, toGalleryItems } = await import('/src/types/userImages.ts');
    const { createSendIntents } = await import('/src/composables/sendIntent.ts');
    const { sessions } = await import('/src/api/index.ts');
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
    const { setRenderPinia, setAppContext } = await import(rendererSource.match(/from "([^\"]*\/view\/vueRender\.ts[^\"]*)"/)[1]);
    const { projectEntries } = await import('/tests/fixtures/chatProjection.ts');
    const { chatViewPolicy } = await import('/src/view/timelinePolicy.ts');
    const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    // Local synthetic screenshot: a visible red selection frame, never a live page capture.
    const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 90;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 160, 90);
    ctx.fillStyle = '#dbeafe'; ctx.fillRect(20, 25, 120, 40);
    ctx.strokeStyle = '#ef4444'; ctx.lineWidth = 4; ctx.strokeRect(18, 23, 124, 44);
    const data = canvas.toDataURL('image/png');
    const first = { id: uuid(1), imageId: uuid(101), source: { tabId: 'fixture-tab-A', generation: 4, url: 'https://annotation.invalid/source-A' }, descriptor: 'button#save', comment: '第一条完整评论：检查保存按钮 <literal>', image: { id: uuid(101), name: 'selection-A.png', media_type: 'image/png', data } };
    const second = { ...first, id: uuid(2), imageId: uuid(102), source: { tabId: 'fixture-tab-B', generation: 7, url: 'https://annotation.invalid/source-B' }, descriptor: 'button#cancel', comment: '第二条完整评论：检查取消按钮', image: { ...first.image, id: uuid(102), name: 'selection-B.png' } };
    const ordinaryCanvas = document.createElement('canvas'); ordinaryCanvas.width = 12; ordinaryCanvas.height = 12;
    const ordinaryCtx = ordinaryCanvas.getContext('2d'); ordinaryCtx.fillStyle = '#22c55e'; ordinaryCtx.fillRect(0, 0, 12, 12);
    const ordinary = { id: uuid(999), name: 'ordinary.png', media_type: 'image/png', data: ordinaryCanvas.toDataURL('image/png') };
    const input = ref(), text = ref(''), error = ref('');
    const renderStreamingHistory = ref(null);
    let pending, lastIntent, disposeHistory, sendTask, revision = 0;
    const sends = createSendIntents({ requestId: () => crypto.randomUUID(), create: async () => { throw new Error('Fixture never creates a session'); }, images: storedImagesToRequest, prepare: prepareAnnotationRequest, chat: sessions.chat });
    async function send(sourceText, images) {
      error.value = '';
      try {
        const intent = sends.capture('annotation-ui-' + ++revision, revision, { sessionId: 'annotation-fixture', sourceText, content: sourceText, images, overrides: {}, selectionVersion: 1, workspaceChoiceVersion: 1 });
        await sends.send(intent);
        lastIntent = intent;
        return intent;
      } catch (reason) { error.value = reason.message; }
    }
    const app = createApp({ setup() {
      const bus = provideSessionBus();
      pending = usePendingUserImages(() => 'annotation-fixture/draft');
      watch(text, value => {
        const ids = new Set(retainAnnotationImages(value, pending.images.value).map(image => image.id));
        for (const image of [...pending.images.value]) if (!ids.has(image.id)) pending.remove(image.id);
      }, { flush: 'sync' });
      bus.on(SESSION_BUS_EVENTS.conversationAnnotationCreated, payload => {
        try {
          const token = encodeAnnotationToken({ kind: 'conversation', text: payload.target.text, comment: payload.comment, agentId: payload.target.agentId });
          if (!input.value.insertAnnotation(token)) throw new Error('composer rejected the annotation token');
        } catch (error) { error.value = error.message; }
      });
      return () => renderStreamingHistory.value?.() ?? h('section', [h(ChatInput, { ref: input, modelText: text.value, 'onUpdate:modelText': value => text.value = value, images: toGalleryItems(pending.images.value), annotationImages: pending.images.value, clearOnSend: false, onSend: value => { sendTask = send(value, pending.snapshot()); }, onRemoveImage: id => pending.remove(id) }), error.value ? h('p', { role: 'alert' }, error.value) : null]);
    } });
    const pinia = createPinia(); app.use(pinia); app.use(ElementPlus); app.use(i18n);
    setRenderPinia(pinia); setAppContext(app._context); app.mount('#composer');
    async function add(annotation) {
      pending.addAnnotation(annotation);
      await nextTick();
      const token = annotationToken({ id: annotation.id, descriptor: annotation.descriptor, comment: annotation.comment });
      if (!input.value.insertAnnotation(token)) throw new Error('Actual composer rejected annotation insertion');
      await nextTick();
    }
    async function history() {
      await sendTask;
      const prepared = lastIntent.preparedRequest;
      const attachments = await Promise.all(prepared.images.map(async image => {
        const binary = atob(image.data.replace(/^data:[^,]*,/, ''));
        const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
        return { device_id: 'fixture-device', path: '/fixture/media/' + hash + '.png', mime_type: image.media_type, filename: image.name };
      }));
      const entry = { entry_key: 'annotation-history', kind: 'input.received', run_id: null, rev: 1, seq: 1, idx: 0, last_seq: 1, step: 0, payload: { request_id: 'annotation-fixture-request', metadata: prepared.metadata, messages: [{ role: 'user', content: prepared.content, attachments }] } };
      const node = projectEntries([entry], chatViewPolicy)[0];
      disposeHistory?.();
      disposeHistory = renderContentItem(node, document.getElementById('history'), { sessionId: 'annotation-fixture', editIntent: ref(null), onResend: (_id, value, attachments) => send(value, attachments.images) });
      await nextTick();
      return entry;
    }

    async function mountStreamingHistory({ sessionId, agentId, cursor, preview }) {
      const { default: Timeline } = await import('/src/components/chat/ChatSkeletonTimeline.vue');
      const { vScan } = await import('/src/directives/scan.ts');
      const timeline = ref();
      let emitFrame, subscriptions = 0, streamClosed = false;
      const nativeFetch = window.fetch;
      const encoder = new TextEncoder();
      // Real SDK observation reader, with only its SSE HTTP response replaced by this fixture.
      window.fetch = (request, init) => {
        if (new URL(String(request), location.href).pathname !== '/api/sessions/updates/subscribe') {
          return nativeFetch.call(window, request, init);
        }
        const body = JSON.parse(init.body);
        if (init.method !== 'POST' || body.session_id !== sessionId || body.agent_id !== agentId
          || body.observation_cursor !== cursor || ++subscriptions !== 1) {
          throw new Error('Unexpected annotation observation subscription');
        }
        const stream = new ReadableStream({
          start(controller) {
            emitFrame = (event, data, eventId) => controller.enqueue(encoder.encode(
              `${eventId ? `id: ${eventId}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            ));
            init.signal.addEventListener('abort', () => {
              if (!streamClosed) controller.close();
              streamClosed = true;
            }, { once: true });
            emitFrame('live_snapshot', { items: [preview] });
          },
          cancel() { streamClosed = true; },
        });
        return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
      };
      disposeHistory?.();
      disposeHistory = undefined;
      app.directive('scan', vScan);
      // Keep the shared i18n and Pinia installation alive while swapping fixture surfaces.
      // The composer must survive the swap (Teleport to its own root): the conversation-annotation
      // consumer inserts the token into it after the picker confirms.
      renderStreamingHistory.value = () => [
        h(Teleport, { to: '#history' }, [
          h('section', { style: 'display:flex;height:650px' }, [h(Timeline, { sessionId, agentId, ref: timeline })]),
        ]),
        h(Teleport, { to: '#composer' }, [
          h('section', [h(ChatInput, { ref: input, modelText: text.value, 'onUpdate:modelText': value => text.value = value, images: toGalleryItems(pending.images.value), annotationImages: pending.images.value, clearOnSend: false, onSend: value => { sendTask = send(value, pending.snapshot()); }, onRemoveImage: id => pending.remove(id) }), error.value ? h('p', { role: 'alert' }, error.value) : null]),
        ]),
      ];
      // The observation `live` event is one incremental op ({rev, op:{put|append|patch}}) since the
      // engine's incremental-preview delivery; this helper keeps the fixture emitting valid frames.
      let liveRev = 0;
      window.annotationStream = {
        emit: (event, data, cursor) => {
          if (event === 'live' && !data?.op) {
            emitFrame(event, { agent_id: data.agent_id, rev: ++liveRev, op: { put: { item: data } } }, cursor);
            return;
          }
          emitFrame(event, data, cursor);
        },
        readDirectory: () => timeline.value?.agent?.appliedWorkspace?.cwd,
        releaseFollow() {
          const view = timeline.value;
          view.beginScrollbarScroll();
          view.scrollContainer.scrollTop = 0;
          view.endScrollbarScroll(false);
        },
        scrollTop: () => timeline.value.scrollContainer.scrollTop,
        dispose() {
          try { window.annotationFixture.dispose(); }
          finally { window.fetch = nativeFetch; }
          return streamClosed;
        },
      };
    }
    window.annotationFixture = { first, second, ordinary, data, add, history, input, text, mountStreamingHistory,
      addMixed: async () => { pending.replace([...pending.snapshot(), ordinary]); await add(second); },
      snapshot: () => pending.snapshot(),
      restore: async snapshot => { text.value = snapshot.text; pending.replace(snapshot.images); await nextTick(); },
      copySource: async () => { text.value = annotationToken({ id: uuid(88), descriptor: 'button#orphan', comment: '' }); pending.clear(); await nextTick(); },
      clear: async () => { text.value = ''; pending.clear(); error.value = ''; await nextTick(); },
      dispose: () => { disposeHistory?.(); app.unmount(); },
    };
    await add(first);
  });

  const composer = page.locator('#composer'), history = page.locator('#history');
  const composerTags = host => host.locator('.cm-chip--annotation');
  const bubbleTags = history.locator('.user-annotation-chip');
  const tooltip = page.locator('.element-descriptor-popover');
  async function hoverExact(tag, which, label) {
    await page.mouse.move(0, 0);
    await tag.scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await tag.hover();
    const expected = await page.evaluate(which => {
      const f = window.annotationFixture, a = f[which];
      return { comment: a.comment, descriptor: a.descriptor, source: a.source, data: f.data };
    }, which);
    await tooltip.getByText(expected.comment + '\n\n' + expected.descriptor, { exact: true }).waitFor();
    await tooltip.getByText(`tabId=${expected.source.tabId}\ngeneration=${expected.source.generation}\n${expected.source.url}`, { exact: true }).waitFor();
    await tooltip.locator('img').waitFor();
    await tooltip.locator('img').evaluate(img => img.decode());
    assert.equal(await tooltip.locator('img').getAttribute('src'), expected.data, label + ': hover shows exact bound PNG bytes');
    assert.deepEqual(await tooltip.locator('img').evaluate(img => [img.naturalWidth, img.naturalHeight]), [160, 90], label + ': selection frame is decoded');
    const otherComment = await page.evaluate(which => window.annotationFixture[which === 'first' ? 'second' : 'first'].comment, which);
    assert.equal((await tooltip.innerText()).includes(otherComment), false, label + ': comments never cross-bind');
  }
  async function galleryOnlyOrdinary(host, label) {
    assert.equal(await host.locator('.image-gallery img').count(), 1, label + ': only ordinary image is a gallery thumbnail');
    await host.getByRole('img', { name: 'ordinary.png', exact: true }).waitFor();
  }
  async function screenshot(name) {
    if (process.env.ANYWHERE_ANNOTATION_SCREENSHOTS === '1') {
      const path = '/tmp/anywhere-browser-annotation-' + name + '.png';
      await page.screenshot({ path });
      console.log('Annotation screenshot:', path);
    }
  }

  await composerTags(composer).waitFor();
  assert.equal(await composerTags(composer).count(), 1, 'one actual annotation chip in ChatEditor');
  assert.equal(await composer.locator('.chat-input-images').count(), 0, 'annotation screenshot is absent from pending ordinary preview');
  await hoverExact(composerTags(composer), 'first', 'composer single');
  await screenshot('composer');
  const saved = await page.evaluate(() => ({ text: window.annotationFixture.text.value, images: window.annotationFixture.snapshot() }));
  await page.evaluate(() => window.annotationFixture.clear());
  assert.equal(await composerTags(composer).count(), 0);
  await page.evaluate(saved => window.annotationFixture.restore(saved), saved);
  await composerTags(composer).waitFor();
  await hoverExact(composerTags(composer), 'first', 'restored draft');
  await composer.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.evaluate(() => window.annotationFixture.addMixed());
  await composerTags(composer).nth(1).waitFor();
  await galleryOnlyOrdinary(composer, 'mixed composer');
  await hoverExact(composerTags(composer).nth(0), 'first', 'same-byte first composer tag');
  await hoverExact(composerTags(composer).nth(1), 'second', 'same-byte second composer tag');
  await Promise.all([page.waitForResponse(response => response.url().endsWith('/api/sessions/chat')), composer.getByRole('button', { name: '发送 (Enter)', exact: true }).click()]);
  const historyEntry = await page.evaluate(() => window.annotationFixture.history());
  await bubbleTags.nth(1).waitFor();
  await galleryOnlyOrdinary(history, 'history renderer');
  const shotImgs = await history.locator('.user-msg-bubble-content img:not(.md-inline-link-icon)').count();
  assert.equal(shotImgs, 0, 'message body has only tags, no annotation screenshot images');
  assert.equal((await history.innerText()).includes('Browser comment (user-provided)'), false, 'wire association explanation stays out of visible message');
  await hoverExact(bubbleTags.nth(0), 'first', 'history first');
  await hoverExact(bubbleTags.nth(1), 'second', 'history second');
  await screenshot('history');
  await history.hover();
  await history.getByRole('button', { name: '编辑并重发', exact: true }).click();
  await composerTags(history).nth(1).waitFor();
  // The renderer's ordinary gallery remains above the inline editor; the editor also has
  // one ordinary pending preview. Neither surface adds annotation captures to that gallery.
  assert.equal(await history.locator('.chat-input-images img').count(), 1, 'edit refill keeps only the ordinary pending preview');
  await hoverExact(composerTags(history).nth(0), 'first', 'edit first binding');
  await hoverExact(composerTags(history).nth(1), 'second', 'edit second binding');
  await screenshot('edit');
  const editContent = history.locator('.cm-content');
  await editContent.click();
  await page.keyboard.press('ControlOrMeta+End');
  // The trailing model-facing block was stripped from the display text; backspaces walk through
  // any prose remainder and then atomically delete the last chip.
  for (let i = 0; i < 60 && (await composerTags(history).count()) > 1; i++) await page.keyboard.press('Backspace');
  await composerTags(history).nth(1).waitFor({ state: 'detached' });
  assert.equal(await composerTags(history).count(), 1, 'Backspace removes one whole annotation tag');
  assert.equal(await history.locator('.chat-input-images img').count(), 1, 'deleting tag leaves no ghost annotation preview');
  {
  }
  await hoverExact(composerTags(history), 'first', 'remaining edit tag');
  const postsBeforeEdit = calls.filter(call => call.path === '/api/sessions/chat').length;
  await Promise.all([page.waitForResponse(response => response.url().endsWith('/api/sessions/chat')), history.getByRole('button', { name: '发送 (Enter)', exact: true }).click()]);
  const posts = calls.filter(call => call.path === '/api/sessions/chat');
  assert.equal(posts.length, postsBeforeEdit + 1);
  const resentTokenSet = new Set(posts.at(-1).body.content.match(/@annotation\[#img\d+\|[^\]]+\]/g) ?? []);
  assert.equal(resentTokenSet.size, 1, 'resend retains only the undeleted tag as a self-describing token');
  assert.equal(posts.at(-1).body.metadata, undefined, 'resend writes no annotation metadata');
  assert.equal(posts.at(-1).body.images.length, 2, 'deleted tag screenshot is absent from resend, ordinary image remains');

  await page.evaluate(() => window.annotationFixture.copySource());
  await composerTags(composer).getByText('标注 · 截图缺失', { exact: true }).waitFor();
  await page.mouse.move(0, 0);
  await composerTags(composer).scrollIntoViewIfNeeded();
  await composerTags(composer).hover();
  await tooltip.getByText('标注截图不可用，请删除此标签或重新截取。', { exact: true }).waitFor();
  assert.equal(await tooltip.locator('img').count(), 0, 'copied raw token never invents a screenshot');
  const postsBeforeMissing = calls.filter(call => call.path === '/api/sessions/chat').length;
  await composer.getByRole('button', { name: '发送 (Enter)', exact: true }).click();
  await composer.getByRole('alert').filter({ hasText: 'Annotation screenshot is missing' }).waitFor();
  assert.equal(calls.filter(call => call.path === '/api/sessions/chat').length, postsBeforeMissing, 'missing screenshot fails before any chat post');
  assert.equal(await composerTags(composer).count(), 1, 'failed send preserves missing tag for repair');
  await screenshot('missing');
  assert.deepEqual(unexpected, [], 'no unmocked API or external request');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  server.assertNoUnexpectedRequests();
  console.log('PASS browser annotation UI: composer/history/edit tags, exact PNG/comment/source hover, same-byte identities, ordinary gallery, restore, atomic deletion, missing screenshot refusal.');

  const sessionId = 'annotation-stream-fixture', agentId = 'main', runId = 'annotation-active-run';
  const spaces = [
    { id: 'initial', device: 'fixture-device', cwd: '/fixture/work/initial' },
    { id: 'changed', device: 'fixture-device', cwd: '/fixture/work/changed' },
  ];
  const workspace = index => ({ id: spaces[index].id, cwd: spaces[index].cwd, list: spaces });
  const runEntry = {
    entry_key: runId, kind: 'run', run_id: runId, seq: 2, idx: 0, last_seq: 2,
    payload: { started_at: 1700000001 },
  };
  streamingOpening = observationOpening(sessionId, agentId, {
    agent: { workspace: workspace(0) }, runId,
    items: [historyEntry, runEntry].map(entry => observationItem(entry, agentId)),
  });
  const preview = {
    item_id: `live:${runId}:1:text`, agent_id: agentId, kind: 'assistant_text',
    run_id: runId, step: 1, started_at: 1700000002, text: '流式回复',
  };
  await page.evaluate(options => window.annotationFixture.mountStreamingHistory(options), {
    sessionId, agentId, cursor: streamingOpening.observation_cursor, preview,
  });
  const reply = text => history.getByText(text, { exact: true });
  await reply(preview.text).waitFor();
  assert.equal(await page.evaluate(() => window.annotationStream.readDirectory()), spaces[0].cwd);
  // A scroll or resize also dismisses tooltips. Keep the same viewport and release the real
  // timeline's bottom-follow before hovering. The existing preview grows by same-line patches.
  await page.evaluate(() => window.annotationStream.releaseFollow());
  const historyTag = bubbleTags.nth(0);
  await hoverExact(historyTag, 'first', 'streaming history');
  const originalTag = await historyTag.elementHandle();
  const originalTooltip = await tooltip.elementHandle();
  assert.ok(originalTag && originalTooltip, 'the history chip and its loaded tooltip are mounted before streaming');
  const scrollTop = await page.evaluate(() => window.annotationStream.scrollTop());
  const assertStillHovering = async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await originalTag.evaluate(tag => tag.isConnected && tag.matches(':hover')), true,
      'the original historical chip stays under the stationary cursor');
    assert.equal(await page.evaluate(() => window.annotationStream.scrollTop()), scrollTop,
      'the timeline does not scroll away from the hovered chip');
  };
  for (const text of ['流式回复第一段', '流式回复第一段和第二段']) {
    await page.evaluate(item => window.annotationStream.emit('live', item), { ...preview, text });
    await reply(text).waitFor({ state: 'visible' });
    await assertStillHovering();
    assert.equal(await originalTooltip.evaluate(element => element.isConnected), true,
      `the original tooltip stays mounted after ${text}`);
    assert.equal(await tooltip.isVisible(), true, `the tooltip stays visible after ${text}`);
  }

  // ── Conversation text annotation: select inside an assistant reply → comment (may stay empty) → chip → send ──
  // The stream fixture stays mounted: its live answer preview is the selectable assistant text.
  // Clear the leftover missing-tag draft first: sending would rightly fail while it sits in the composer.
  await page.evaluate(() => { window.annotationFixture.text.value = ''; });
  const composerSurface = page.locator('#composer');
  const replyText = history.getByText('流式回复第一段和第二段', { exact: true });
  await replyText.waitFor({ state: 'visible' });
  // Real drag-select: the picker listens for document mouseup, which selectText() never fires.
  const bounds = await replyText.boundingBox();
  await page.mouse.move(bounds.x + 4, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 4, bounds.y + bounds.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.locator('.ca-hint').waitFor();
  await page.locator('.ca-hint').click();
  const commentBox = page.locator('.ca-comment');
  await commentBox.waitFor();
  // Empty comment is allowed: confirm without typing anything.
  await commentBox.getByRole('button', { name: '确认', exact: true }).click();
  // The composer holds the earlier browser chips too; pick the chip whose label is the conversation one.
  const convChip = composerSurface.locator('.cm-chip--annotation', { hasText: '批注' }).last();
  await convChip.waitFor();
  await convChip.hover();
  await tooltip.getByText('流式回复第一段和第二段', { exact: true }).waitFor();
  await tooltip.getByText(/未填写评论/).waitFor();
  await tooltip.getByText(/来源代理：/).waitFor();
  // Send: the request metadata must carry the messageText annotation bound to the token.
  await Promise.all([page.waitForResponse(response => response.url().endsWith('/api/sessions/chat')), composerSurface.getByRole('button', { name: '发送 (Enter)', exact: true }).click()]);
  const conversationPost = calls.filter(call => call.path === '/api/sessions/chat').at(-1);
  assert.equal(conversationPost.body.metadata, undefined, 'conversation comments write no annotation metadata');
  const convTokens = (conversationPost.body.content.match(/@annotation\[[^\]]+\|agent:main\]/g) ?? []);
  assert.equal(convTokens.length, 1, 'one self-describing conversation token rides the request');
  const convBody = convTokens[0].slice('@annotation['.length, -1);
  const [quotedText, quotedComment] = convBody.split('|');
  const unquote = field => JSON.parse('"' + field.slice(1, -1).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"');
  assert.equal(unquote(quotedText), '流式回复第一段和第二段');
  assert.equal(unquote(quotedComment), '');
  assert.ok(conversationPost.body.content.includes('Comment (user-provided)'));
  assert.ok(!conversationPost.body.content.includes('流式回复第一段和第二段\n\nBrowser annotation'), 'no browser association line for a text annotation');
  assert.ok((conversationPost.body.images ?? []).length === 0, 'text annotation sends no image attachment');

  const snapshot = streamingOpening.snapshot;
  await page.evaluate(({ snapshot, cursor }) => window.annotationStream.emit('update', { snapshot }, cursor), {
    cursor: `fixture-${sessionId}-2`,
    snapshot: { ...snapshot, rev: 2, agents: [{ ...snapshot.agents[0], rev: 2, workspace: workspace(1) }] },
  });
  await page.waitForFunction(expected => window.annotationStream.readDirectory() === expected, spaces[1].cwd);
  await tooltip.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.annotationStream.dispose()), true, 'unmount aborts the owned SSE stream');
  assert.equal(calls.filter(({ path }) => path === '/api/sessions/timeline/read').length, 1, 'one fixture opening read');
  assert.deepEqual(unexpected, [], 'no unmocked API or external request during the stream');
  assert.deepEqual(errors, [], 'no browser runtime errors during the stream');
  server.assertNoUnexpectedRequests();
  console.log('PASS browser annotation history tooltip survives two SDK live replies and closes on a same-device directory change.');
} finally {
  try { if (page) await closeFixturePage(page); }
  finally {
    try { await browser?.close(); }
    finally { await server.close(); }
  }
}
