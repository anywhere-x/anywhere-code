// Real Timeline/SDK and ChatView CSS; every HTTP/SSE domain request stays inside fixtures.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installObservationFixture, observationItem, observationOpening, waitForObservationSubscription } from './fixtures/sessionObservation.mjs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const entry = (key, kind, payload, seq, runId) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev: 1, run_id: runId, step: 1, replaces: [] });
const round = (id, seq, paragraphs = 16) => ({
  run: entry(id, 'run', { title: id, started_at: seq, trigger_entry_key: `input-${id}`, trigger: { kind: 'user_message', request_id: `request-${id}` } }, seq + 1, id),
  items: [
    entry(`input-${id}`, 'input.received', { request_id: `request-${id}`, messages: [{ role: 'user', content: `问题 ${id}` }] }, seq, id),
    entry(`answer-${id}`, 'model.call.content', { content: `回答 ${id}\n\n` + Array.from({ length: paragraphs }, (_, i) => `段落 ${i}：独立滚动条回归测试中的真实消息内容。`).join('\n\n') }, seq + 2, id),
  ],
});
const rounds = [round('one', 10), round('two', 20), round('three', 30)];
const other = [round('switched', 100, 38)];
other[0].items[1].payload.content += '\n\n```html\n' + `<div style="height:60px">Card wheel</div>
  <div id="nested" style="height:64px;overflow:auto"><div style="height:900px">Inner wheel</div></div>` + '\n```';
const observed = ({ run, items }) => [run, ...items].map(item => observationItem(item, 'main'));
const errors = [], unexpected = [], requests = [];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/detached-scrollbar-contract`, route => route.fulfill({ contentType: 'text/html', body: '<html><body style="margin:0"><div id="root"></div></body></html>' }));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    const body = route.request().postDataJSON() || {};
    requests.push({ path, body });
    if (path === '/api/skills/project' && route.request().method() === 'GET') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: [] }) });
    }
    if (path === '/api/sessions/timeline/read' && body.agent_id === 'main'
      && ['fixture', 'other'].includes(body.session_id)) {
      const visible = body.session_id === 'other' ? other : rounds;
      const opening = observationOpening(body.session_id, 'main', { items: visible.flatMap(observed) });
      return route.fulfill({ json: opening });
    }
    if (path === '/api/skills') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: [] }) });
    }
    unexpected.push({ path, body });
    return route.fulfill({ status: 501, contentType: 'application/json', body: JSON.stringify({ error: 'unexpected fixture request' }) });
  });
  await installObservationFixture(page);
  await page.goto(`${origin}/detached-scrollbar-contract`);
  await page.evaluate(async () => {
    await Promise.all([
      import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'),
      import('/node_modules/element-plus/dist/index.css'),
    ]);
    const { createApp, h, ref, computed } = await import('/node_modules/.vite/deps/vue.js');
    const { createPinia } = await import('/node_modules/.vite/deps/pinia.js');
    const { default: Timeline } = await import('/src/components/chat/ChatSkeletonTimeline.vue');
    const { default: DetachedScrollbar } = await import('/src/components/common/DetachedScrollbar.vue');
    const { default: TaskStepList } = await import('/src/components/chat/TaskStepList.vue');
    const { default: ActiveProcessList } = await import('/src/components/chat/ActiveProcessList.vue');
    const { default: ChatEditor } = await import('/src/components/chat/ChatEditor.vue');
    // Import the actual page for its scoped styles, without mounting its workflow or making writes.
    const { default: ChatView } = await import('/src/views/ChatView.vue');
    if (!ChatView.__scopeId) throw new Error('ChatView scoped style identity is missing');
    const scoped = { [ChatView.__scopeId]: '' };
    const timelineModule = await (await fetch('/src/components/chat/ChatSkeletonTimeline.vue')).text();
    const renderModuleUrl = timelineModule.match(/from "([^\"]*\/view\/vueRender\.ts[^\"]*)"/)[1];
    const { setRenderPinia, setAppContext } = await import(renderModuleUrl);
    const timeline = ref(), session = ref('fixture'), stuck = ref(true), inputHeight = ref(90), topHeight = ref(48), paneHeight = ref(700);
    const showPanels = ref(false), openPanel = ref(null), showEditor = ref(false), editorText = ref('');
    const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `fixture-task-${i}`, subject: `浮层任务 ${i}`, state: i === 0 ? 'in_progress' : 'pending' }));
    const processes = [{ process_id: 'fixture-process', agent_id: 'main', device_id: 'fixture-device', description: '隔离进程浮层', started_at: null }];
    const container = computed(() => timeline.value?.scrollContainer ?? null);
    const navigationContainer = ref(null);
    const events = [], processOpenRequests = [];
    const app = createApp({ setup: () => () => h('main', { style: `height:${paneHeight.value}px;width:900px` }, [
      h('section', { ...scoped, class: 'chat-pane', 'aria-label': '测试会话' }, [
        h('header', { ...scoped, 'data-testid': 'status', style: `height:${topHeight.value}px;flex:none` }, '动态会话状态栏'),
        h('div', { ...scoped, class: 'chat-view', ref: navigationContainer }, [
          h(Timeline, { key: session.value, sessionId: session.value, agentId: 'main', showRunNavigation: true, navigationContainer: navigationContainer.value, detachedScrollbar: true, ref: timeline, onStickChange: value => { stuck.value = value; } }),
          h('div', { ...scoped, class: 'input-area', 'data-testid': 'composer' }, [
            h('div', { ...scoped, class: 'message-composer', 'data-testid': 'composer-scroll' }, [
              showPanels.value ? h('div', { ...scoped, class: 'composer-panels' }, [
                h(TaskStepList, { 'data-testid': 'task-chip', tasks, floating: true, open: openPanel.value === 'tasks', 'onUpdate:open': value => { openPanel.value = value ? 'tasks' : null; } }),
                h(ActiveProcessList, { 'data-testid': 'process-chip', processes, onOpen: (...args) => { processOpenRequests.push(args); } }),
              ]) : null,
              showEditor.value ? h(ChatEditor, { 'data-testid': 'fixture-editor', modelValue: editorText.value, 'onUpdate:modelValue': value => { editorText.value = value; } }) : null,
              h('div', { style: `height:${inputHeight.value}px` }, '动态输入区域'),
            ]),
          ]),
          h(DetachedScrollbar, { container: container.value, ariaLabel: '测试消息滚动条', onScrollStart: () => { events.push('start'); timeline.value?.beginScrollbarScroll(); }, onScrollEnd: allowFollow => { events.push('end'); timeline.value?.endScrollbarScroll(allowFollow); } }),
        ]),
      ]),
    ]) });
    const pinia = createPinia(); app.use(pinia);
    app.use((await import('/src/i18n/index.ts')).i18n);
    app.config.globalProperties.$t = (await import('/src/composables/useLocale.ts')).t;
    setRenderPinia(pinia); setAppContext(app._context);
    app.mount('#root');
    window.__scroll = { app, timeline, session, stuck, inputHeight, topHeight, paneHeight, container, events, processOpenRequests, showPanels, openPanel, showEditor, editorText };
    window.__entryScrollSamples = [];
    window.__observeEntryScroll = true;
    document.addEventListener('scroll', event => {
      if (!window.__observeEntryScroll || event.target !== container.value) return;
      const el = container.value;
      if (el.scrollHeight > el.clientHeight) {
        window.__entryScrollSamples.push({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight });
      }
    }, true);
  });
  const bar = page.getByRole('scrollbar', { name: '测试消息滚动条' });
  await bar.waitFor();
  await waitForObservationSubscription(page, 'fixture');
  await page.getByText('回答 three', { exact: false }).waitFor();
  const snapshot = () => page.evaluate(() => {
    const state = window.__scroll, el = state.container.value;
    return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight, height: el.clientHeight, stuck: state.stuck.value };
  });
  const waitBottom = () => page.waitForFunction(() => {
    const { container, stuck } = window.__scroll, el = container.value;
    return stuck.value && el.scrollHeight > el.clientHeight && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) < 2;
  });
  // Settle actual rendering/resize observers, not an arbitrary timer.
  const frames = () => page.evaluate(() => new Promise(resolve => {
    let left = 20;
    const tick = () => --left ? requestAnimationFrame(tick) : resolve();
    requestAnimationFrame(tick);
  }));
  const geometry = async () => {
    const pane = await page.getByRole('region', { name: '测试会话' }).boundingBox();
    const rail = await bar.boundingBox();
    const header = await page.getByTestId('status').boundingBox();
    const input = await page.getByTestId('composer').boundingBox();
    // The conversation card between the title bar and the pane bottom has its own margin and border, and keeps
    // the rail inset from its edge. Those are product values: measure them instead of assuming the card fills the pane.
    const card = await page.evaluate(() => {
      const view = document.querySelector('.chat-view'), rect = view.getBoundingClientRect(), style = getComputedStyle(view);
      const px = value => parseFloat(value);
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, marginTop: px(style.marginTop), marginBottom: px(style.marginBottom),
        border: { top: px(style.borderTopWidth), right: px(style.borderRightWidth), bottom: px(style.borderBottomWidth), left: px(style.borderLeftWidth) } };
    });
    const inset = await bar.evaluate(el => { const style = getComputedStyle(el); return { top: parseFloat(style.top), right: parseFloat(style.right), bottom: parseFloat(style.bottom) }; });
    // Inside the card border: the box that the absolute rail and run navigation are positioned against.
    const inner = { x: card.x + card.border.left, y: card.y + card.border.top, right: card.x + card.width - card.border.right, bottom: card.y + card.height - card.border.bottom };
    const viewport = await page.evaluate(() => {
      const rect = window.__scroll.container.value.getBoundingClientRect();
      return { y: rect.y, bottom: rect.bottom, height: rect.height };
    });
    // The rail spans the chat-view: it starts below the title bar and runs alongside the composer.
    assert.ok(Math.abs(card.y - header.y - header.height - card.marginTop) < 2 && Math.abs(rail.y - inner.y - inset.top) < 2 && Math.abs(rail.height - (inner.bottom - inner.y - inset.top - inset.bottom)) < 2, `rail spans the chat-view below the title bar: ${JSON.stringify({ pane, rail, header, card, inset })}`);
    assert.ok(rail.y > pane.y, 'rail must not cover the title bar');
    assert.ok(Math.abs(rail.x + rail.width - inner.right + inset.right) < 2, 'rail stays on the chat-view right edge');
    assert.ok(rail.x + rail.width <= inner.right && rail.y >= inner.y - 1 && rail.y + rail.height <= inner.bottom + 1, 'rail stays inside the chat-view card, never in the splitter gap');
    assert.ok(Math.abs(viewport.y - inner.y) < 2, 'messages start below statusbar');
    assert.ok(Math.abs(viewport.bottom - input.y) < 2, 'messages end above input');
    assert.ok(Math.abs(input.y + input.height - inner.bottom) < 2 && Math.abs(card.y + card.height + card.marginBottom - pane.y - pane.height) < 2, 'input stays at pane bottom');
    assert.ok(Math.abs(viewport.height + input.height - (inner.bottom - inner.y)) < 2, 'message viewport excludes both normal-flow regions');
    const navigation = page.getByRole('navigation', { name: '运行轮次导航' });
    const navRect = await navigation.boundingBox();
    const railCenter = rail.y + rail.height / 2;
    assert.ok(Math.abs(navRect.y + navRect.height / 2 - railCenter) < 2, 'compact round navigation is centered in the chat-view beside messages and composer');
    assert.ok(navRect.y >= rail.y - 1 && navRect.y + navRect.height <= rail.y + rail.height + 1, 'round navigation stays below the title bar and within the chat-view');
    assert.ok(Math.abs(navRect.x - inner.x) < 2, 'round navigation stays on the chat-view left edge');
    const markers = navigation.getByRole('button');
    const markerRects = await markers.evaluateAll(buttons => buttons.map(button => {
      const rect = button.getBoundingClientRect();
      return { y: rect.y, height: rect.height };
    }));
    const first = markerRects[0], last = markerRects.at(-1);
    assert.ok(first.y - navRect.y < 10, 'first round starts at the top of the compact rail');
    assert.ok(Math.abs((first.y + last.y + last.height) / 2 - railCenter) < 2, 'the marker group stays centered as composer and status heights change');
    assert.ok(last.y + last.height - first.y <= markerRects.reduce((sum, marker) => sum + marker.height, 0) + 1, 'round markers keep their compact spacing instead of stretching into the composer');
    const composer = await page.getByTestId('composer-scroll').boundingBox();
    assert.ok(composer.x >= navRect.x + navRect.width, 'composer content leaves the navigation hit area clear');
  };
  const assertEntryPinned = async label => {
    await frames();
    const samples = await page.evaluate(() => {
      window.__observeEntryScroll = false;
      return window.__entryScrollSamples;
    });
    assert.ok(samples.length > 0, `${label}: capture actual entry scrolling`);
    assert.ok(samples.every(({ top, max }) => Math.abs(max - top) < 2), `${label}: entry must align directly without intermediate animated positions: ${JSON.stringify(samples)}`);
  };
  await waitBottom();
  await assertEntryPinned('initial asynchronous history');
  await geometry();
  assert.equal(await page.evaluate(() => getComputedStyle(window.__scroll.container.value).scrollbarWidth), 'none', 'detached mode hides native scrollbar');
  const beforeGrow = await snapshot();
  await page.evaluate(() => { window.__scroll.inputHeight.value += 100; window.__scroll.topHeight.value += 20; });
  await waitBottom(); await geometry();
  const afterGrow = await snapshot();
  assert.ok(afterGrow.height < beforeGrow.height - 110, `dynamic top and bottom regions reduce message viewport: ${JSON.stringify({ beforeGrow, afterGrow })}`);

  // Keyboard interactions run on the accessible detached scrollbar alongside the real run rail.
  assert.equal(await page.getByRole('navigation', { name: '运行轮次导航' }).getByRole('button').count(), 3);
  await bar.focus();
  await page.keyboard.press('Home');
  await page.waitForFunction(() => window.__scroll.container.value.scrollTop < 2 && !window.__scroll.stuck.value);
  await page.keyboard.press('PageDown');
  await page.waitForFunction(() => window.__scroll.container.value.scrollTop > 50);
  const pageDown = await snapshot();
  assert.ok(pageDown.top <= pageDown.height + 2, 'PageDown advances by no more than one message viewport');
  await page.keyboard.press('PageUp');
  await page.waitForFunction(previous => window.__scroll.container.value.scrollTop < previous - 30, pageDown.top);
  await page.keyboard.press('End'); await waitBottom();
  await page.keyboard.press('ArrowUp');
  await frames();
  const nearBottom = await snapshot();
  assert.ok(Math.abs(nearBottom.max - nearBottom.top - 40) < 2, `ArrowUp moves 40px even within bottom threshold: ${JSON.stringify(nearBottom)}`);
  assert.equal(nearBottom.stuck, false, 'one ArrowUp releases follow even within 80px of bottom');
  await page.keyboard.press('ArrowDown'); await waitBottom();
  await bar.hover();
  await page.mouse.wheel(0, -40);
  await page.waitForFunction(() => {
    const { container, stuck } = window.__scroll, el = container.value;
    return !stuck.value && el.scrollHeight - el.clientHeight - el.scrollTop >= 39;
  });
  await frames();
  assert.equal((await snapshot()).stuck, false, 'wheel up over detached rail stays released after settling');
  await page.mouse.wheel(0, 10000); await waitBottom();

  // Derive the thumb from the scrollbar's accessible value and rendered geometry.
  // The role element owns the track; its single direct child is the painted draggable thumb.
  const thumb = bar.locator(':scope > *').first();
  const drag = async (fraction, hold = false) => {
    const track = await bar.boundingBox(), handle = await thumb.boundingBox();
    assert.ok(handle.height > 0 && handle.height < track.height, 'overflow has a visible proportional thumb');
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, track.y + handle.height / 2 + (track.height - handle.height) * fraction, { steps: 12 });
    if (!hold) await page.mouse.up();
  };
  await drag(.35, true);
  await frames();
  assert.equal((await snapshot()).stuck, false, 'drag start releases follow before pointerup');
  await page.mouse.up();
  await frames();
  const reading = await snapshot();
  assert.ok(reading.top > 0 && reading.top < reading.max - 100, 'thumb drag reaches history');
  await page.evaluate(() => { window.__scroll.inputHeight.value += 45; });
  await frames(); await geometry();
  assert.ok(Math.abs((await snapshot()).top - reading.top) < 2, 'input resize preserves history reading position');
  assert.equal((await snapshot()).stuck, false);
  const beforeAppend = await snapshot(), thumbBefore = await thumb.boundingBox();
  const appended = round('appended', 40, 34);
  await page.evaluate(upsert_items => window.__observationFixture.update('fixture', { upsert_items }), observed(appended));
  await page.waitForFunction(previous => {
    const el = window.__scroll.container.value;
    return el.scrollHeight - el.clientHeight > previous + 200;
  }, beforeAppend.max);
  await frames();
  assert.ok(Math.abs((await snapshot()).top - beforeAppend.top) < 2, 'SSE append preserves history position');
  assert.ok((await thumb.boundingBox()).height < thumbBefore.height - 1, 'content append recomputes thumb size');
  assert.equal((await snapshot()).stuck, false);
  await drag(1); await waitBottom();
  const followAppend = round('latest', 50, 24);
  const oldMax = (await snapshot()).max;
  await page.evaluate(upsert_items => window.__observationFixture.update('fixture', { upsert_items }), observed(followAppend));
  await page.waitForFunction(max => {
    const el = window.__scroll.container.value;
    return el.scrollHeight - el.clientHeight > max + 200;
  }, oldMax);
  await waitBottom();
  const oldThumbHeight = (await thumb.boundingBox()).height;
  await page.evaluate(() => { window.__scroll.paneHeight.value -= 100; });
  await frames(); await waitBottom(); await geometry();
  assert.ok((await thumb.boundingBox()).height < oldThumbHeight - 1, 'pane resize recomputes thumb size');
  assert.equal(await bar.getAttribute('aria-orientation'), 'vertical');
  assert.ok(Number(await bar.getAttribute('aria-valuenow')) > 0, 'accessible scroll value updates');
  assert.deepEqual(await page.evaluate(() => window.__scroll.events.filter(value => value === 'start').length === window.__scroll.events.filter(value => value === 'end').length), true, 'every interaction finishes');

  // An oversized composer reaches its cap and scrolls internally, leaving messages usable.
  // Leave enough space above the task popover so a 20px scroll does not cross placement boundaries.
  await page.setViewportSize({ width: 1100, height: 1000 });
  await page.evaluate(() => { window.__scroll.paneHeight.value = 850; window.__scroll.inputHeight.value = 1000; window.__scroll.showPanels.value = true; });
  await frames(); await waitBottom(); await geometry();
  const capped = await page.getByTestId('composer').evaluate(el => {
    const view = el.parentElement, inner = el.querySelector('[data-testid="composer-scroll"]');
    return { input: el.getBoundingClientRect().height, view: view.getBoundingClientRect().height, innerHeight: inner.clientHeight, innerContent: inner.scrollHeight, overflow: getComputedStyle(inner).overflowY, messages: window.__scroll.container.value.clientHeight };
  });
  assert.ok(capped.input <= capped.view * .6 + 2 && capped.input >= capped.view * .6 - 2, `oversized input is capped at 60%: ${JSON.stringify(capped)}`);
  assert.ok(capped.innerContent > capped.innerHeight && ['auto', 'scroll'].includes(capped.overflow), 'composer content scrolls internally');
  assert.ok(capped.messages >= capped.view * .4 - 2, 'at least 40% remains for message viewport');
  const beforeInnerWheel = await snapshot();
  await page.getByTestId('composer-scroll').hover(); await page.mouse.wheel(0, 300);
  await page.waitForFunction(() => document.querySelector('[data-testid="composer-scroll"]').scrollTop > 100);
  assert.ok(Math.abs((await snapshot()).top - beforeInnerWheel.top) < 2, 'composer scrolling does not move messages');
  await page.getByTestId('composer-scroll').evaluate(el => { el.scrollTop = 0; });
  // The background entry only requests opening the resource view; it owns no popup or layout change.
  await frames();
  const beforeProcessOpen = { scroll: await snapshot(), rail: await bar.boundingBox(), composer: await page.getByTestId('composer').boundingBox() };
  await page.getByTestId('process-chip').getByRole('button').click();
  await frames();
  assert.deepEqual(await page.evaluate(() => window.__scroll.processOpenRequests), [[]], 'background entry emits one open request without arguments');
  assert.equal(await page.getByRole('dialog').count(), 0, 'background entry creates no popup');
  assert.deepEqual({ scroll: await snapshot(), rail: await bar.boundingBox(), composer: await page.getByTestId('composer').boundingBox() }, beforeProcessOpen, 'background open request preserves message scroll and composer/rail geometry');
  await geometry();

  // The floating child task popover remains painted and hit-testable above the clipped composer.
  const taskAnchor = page.getByTestId('task-chip').getByRole('button').first();
  await taskAnchor.click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor(); await frames();
  const painted = await dialog.evaluate(el => {
    const rect = el.getBoundingClientRect(), composer = document.querySelector('[data-testid="composer-scroll"]').getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + Math.min(12, rect.height / 2));
    return { top: rect.top, bottom: rect.bottom, composerTop: composer.top, painted: !!hit && el.contains(hit) };
  });
  assert.ok(painted.top < painted.composerTop && painted.bottom <= painted.composerTop + 2, `task-chip popup appears above composer overflow: ${JSON.stringify(painted)}`);
  assert.ok(painted.painted, 'task-chip popup is visible and hit-testable outside composer');
  const anchorBefore = await taskAnchor.boundingBox(), panelBefore = await dialog.boundingBox();
  await page.getByTestId('composer-scroll').evaluate(el => { el.scrollTop = 20; });
  await frames();
  const anchorAfter = await taskAnchor.boundingBox(), panelAfter = await dialog.boundingBox();
  const anchorShift = anchorAfter.y - anchorBefore.y, panelShift = panelAfter.y - panelBefore.y;
  assert.ok(Math.abs(anchorShift + 20) < 2, 'task-chip trigger follows composer scroll');
  assert.ok(Math.abs(panelShift - anchorShift) < 2, `task-chip floating panel follows its trigger: ${JSON.stringify({ anchorShift, panelShift })}`);
  await page.getByTestId('composer-scroll').evaluate(el => { el.scrollTop = 0; });
  await frames();
  await taskAnchor.click();
  await dialog.waitFor({ state: 'hidden' });
  // The real editor's slash popup follows ancestor scrolling and window resizing as well.
  await page.evaluate(() => { window.__scroll.showPanels.value = false; window.__scroll.showEditor.value = true; });
  await page.getByTestId('composer-scroll').evaluate(el => { el.scrollTop = 0; });
  const editor = page.getByTestId('fixture-editor');
  await editor.getByRole('textbox').click();
  await page.keyboard.type('/');
  const slash = page.locator('.slash-panel');
  await slash.waitFor(); await frames();
  assert.ok(await slash.getByRole('option').count() > 0, 'real editor offers built-in slash commands from isolated skill fixtures');
  const editorBefore = await editor.boundingBox(), slashBefore = await slash.boundingBox();
  await page.getByTestId('composer-scroll').evaluate(el => { el.scrollTop = 20; });
  await frames();
  const editorAfter = await editor.boundingBox(), slashAfter = await slash.boundingBox();
  assert.ok(Math.abs(editorAfter.y - editorBefore.y + 20) < 2, 'editor moves with composer scroll');
  assert.ok(Math.abs((slashAfter.y - slashBefore.y) - (editorAfter.y - editorBefore.y)) < 2, 'slash panel follows editor ancestor scrolling');
  const slashGap = editorAfter.y - slashAfter.y - slashAfter.height;
  await page.setViewportSize({ width: 1050, height: 900 });
  await frames();
  const editorResized = await editor.boundingBox(), slashResized = await slash.boundingBox();
  assert.ok(Math.abs(editorResized.y - slashResized.y - slashResized.height - slashGap) < 2, 'slash panel keeps its editor gap after viewport resize');
  await editor.getByRole('textbox').press('Escape');
  await slash.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.__scroll.inputHeight.value = 235; window.__scroll.showPanels.value = false; window.__scroll.showEditor.value = false; });
  await frames(); await waitBottom(); await geometry();

  // Keep the detached component mounted while the keyed Timeline supplies a different element.
  await page.evaluate(() => {
    window.__entryScrollSamples = [];
    window.__observeEntryScroll = true;
    window.__oldScroller = window.__scroll.container.value;
    window.__scroll.session.value = 'other';
  });
  await page.getByText('回答 switched', { exact: false }).waitFor();
  await waitForObservationSubscription(page, 'other');
  await page.waitForFunction(() => window.__scroll.container.value !== window.__oldScroller
    && !window.__oldScroller.isConnected && window.__observationFixture.activeSubscriptions() === 1);
  await waitBottom();
  await assertEntryPinned('switched session history');
  await bar.focus(); await page.keyboard.press('Home');
  await page.waitForFunction(() => window.__scroll.container.value.scrollTop < 2 && !window.__scroll.stuck.value);
  const switchedValue = await bar.getAttribute('aria-valuenow');
  // Give the retired element independent geometry: a leaked listener/observer must not read it.
  await page.evaluate(() => {
    const old = window.__oldScroller;
    old.style.cssText = 'position:absolute;top:720px;width:400px;height:80px;overflow:auto';
    const filler = document.createElement('div'); filler.style.height = '2400px'; old.replaceChildren(filler);
    document.body.append(old);
    old.scrollTop = 400;
    old.dispatchEvent(new Event('scroll'));
  });
  await frames();
  assert.equal(await bar.getAttribute('aria-valuenow'), switchedValue, 'old container scroll/resize cannot update rebound scrollbar');
  await page.keyboard.press('End'); await waitBottom();
  assert.equal(await page.evaluate(() => window.__oldScroller.scrollTop), 400, 'new scrollbar interactions leave old container untouched');
  const card = page.frameLocator('iframe.md-html-frame');
  const inner = card.locator('#nested');
  await inner.waitFor();
  await frames(); await waitBottom();
  await inner.evaluate(el => { el.scrollTop = 400; });
  await inner.hover();
  await page.mouse.wheel(0, -60);
  await frames();
  assert.ok(await inner.evaluate(el => el.scrollTop < 400 && el.scrollTop > 0));
  assert.equal((await snapshot()).stuck, true, 'an inner scroll keeps the conversation pinned');
  await card.getByText('Card wheel').hover();
  const pinned = await snapshot();
  await page.mouse.wheel(0, -48);
  await frames();
  const released = await snapshot();
  assert.equal(released.stuck, false, 'wheel up inside a sandbox must release outer following');
  assert.ok(pinned.top - released.top >= 45 && pinned.top - released.top <= 51, 'one native scroll, no double forwarding');
  await page.evaluate(() => { window.__scroll.inputHeight.value += 25; });
  await frames();
  assert.ok(Math.abs((await snapshot()).top - released.top) < 2, 'later layout changes must not pull the reader down');
  await card.getByText('Card wheel').hover();
  await page.mouse.wheel(0, 200);
  await waitBottom();
  await page.evaluate(() => window.__scroll.app.unmount());
  await page.waitForFunction(() => window.__observationFixture.activeSubscriptions() === 0);
  assert.ok(requests.some(({ body }) => body.session_id === 'fixture') && requests.some(({ body }) => body.session_id === 'other'));
  assert.deepEqual(unexpected, [], 'all domain HTTP requests must have explicit fixtures');
  assert.deepEqual(errors, []);
  console.log('PASS detached scrollbar: actual ChatView CSS, full-height rail, normal-flow regions, resize follow/history, drag release/relock, Home/End/Page/Arrow keys, near-bottom follow intent, rail wheel, sandbox wheel handoff and nested scrolling, SSE/resize thumb updates, 60% composer cap/internal scroll, background open request without popup/layout change, unclipped child task floating popover and session rebinding; no product writes');
} finally {
  await browser.close();
}
