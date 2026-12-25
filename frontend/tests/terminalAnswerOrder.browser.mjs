import { observationItem } from "./fixtures/sessionObservation.mjs";
// Real TimelineSync -> chat policy -> ConversationStore/View -> product renderers.
// Only API timeline facts are fixtures; no projected nodes or DOM are manufactured.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const entry = (key, kind, payload, seq, runId = 'interrupted') => ({
  entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev: 1,
  run_id: runId, step: 1, replaces: [],
});
const running = entry('interrupted', 'run', { started_at: 1700000000 }, 1);
const mcpWarning = entry('mcp-warning', 'tools.resolved', {
  failed_sources: [{ name: 'docs', reason: 'mcp_timeout' }],
}, 2);
const oldAnswer = entry('old-answer', 'model.call.content', { content: '先前回答：还需要继续处理。', stopped_by: 'user' }, 3);
const input = entry('followup-input', 'input.received', {
  request_id: 'followup', messages: [{ role: 'user', content: '追加要求：请先核对顺序。' }],
}, 4);
const thinking = stoppedBy => entry('later-thinking', 'model.call.reasoning', {
  reasoning: '后续思考：正在核对追加要求。', stopped_by: stoppedBy,
  timing: { first_token_ms: 0, text_first_ms: 1200 },
}, 5);
const ended = {
  ...running, rev: 2, last_seq: 6,
  payload: { ...running.payload, outcome: 'interrupted', ended_at: 1700000005,
    stop_reason: { kind: 'user_stopped', text: 'Fixture: user interrupted the run' } },
};
const finalRun = entry('final', 'run', {
  started_at: 1700000010, ended_at: 1700000012, outcome: 'completed',
}, 10, 'final');
const finalAnswer = entry('final-answer', 'model.call.content', { content: '独立最终回答：结果正常保留。' }, 11, 'final');
const executablePath = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].find(path => existsSync(path));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });

try {
  for (const mode of ['incremental', 'history']) {
    const requests = [], errors = [];
    const thought = thinking(mode === 'incremental' ? 'user' : 'parent');
    const detail = { rev: 2, run: ended, items: [mcpWarning, oldAnswer, input, thought] };
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1100, height: 1000 } });
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route(`${origin}/terminal-answer-order-contract`, route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body style="margin:0"><div id="app"></div><main id="timeline" class="skeleton-timeline" style="width:min(900px,100%);height:950px;margin:auto;box-sizing:border-box"></main></body></html>',
    }));
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith('/api/')) return route.continue();
      const body = route.request().postDataJSON();
      requests.push({ path, body });
      if (path === '/api/sessions/timeline/read' && body?.run_id === 'interrupted') {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
          run: observationItem(detail.run, 'main'),
          items: detail.items.map(item => observationItem(item, 'main')),
        }) });
      }
      return route.fulfill({ status: 501, body: '{"error":"unexpected fixture request"}' });
    });
    await page.goto(`${origin}/terminal-answer-order-contract`);
    await page.evaluate(async () => {
      await Promise.all([
        import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'),
        import('/src/components/chat/ChatSkeletonTimeline.vue'), import('/node_modules/element-plus/dist/index.css'),
      ]);
      const { createApp } = await import('/node_modules/.vite/deps/vue.js');
      const storeSource = await (await fetch('/src/stores/app.ts')).text();
      const { createPinia } = await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
      const { ConversationStore } = await import('/tests/fixtures/browserSkeleton.ts');
      const { sessionTimelineEntries } = await import('/tests/fixtures/chatProjection.ts');
      const { TimelineSync } = await import('/src/composables/timelineSync.ts');
      const { ConversationView } = await import('/tests/fixtures/browserSkeleton.ts');
      const { chatViewPolicy } = await import('/src/view/timelinePolicy.ts');
      const { renderContentItem, renderRunBoundary } = await import('/src/view/renderers.ts');
      const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
      const { setRenderPinia, setAppContext } = await import(rendererSource.match(/from "([^"]*vueRender.ts[^"]*)"/)[1]);
      const { setLocale, t } = await import('/src/composables/useLocale.ts');
      const { vScan } = await import('/src/directives/scan.ts');
      const app = createApp({ render: () => null }), pinia = createPinia();
      app.use(pinia); app.use((await import('/src/i18n/index.ts')).i18n); app.directive('scan', vScan);
      app.config.globalProperties.$t = t;
      app.mount('#app'); setRenderPinia(pinia); setAppContext(app._context); setLocale('zh-CN');
      const store = new ConversationStore('terminal-answer-order'), sync = new TimelineSync(store, chatViewPolicy);
      const display = new Map();
      const context = { sessionId: 'fixture', runItems: id => store.state.nodes.filter(node => node.runKey === id) };
      const view = new ConversationView({
        store, scroll: {}, displayMemory: { get: id => display.get(id), set: (id, value) => display.set(id, value) },
        runNeedsDetail: id => store.state.nodes.find(node => node.kind === 'run' && node.runId === id)?.loadState !== 'complete',
        host: {
          renderItem: (item, host) => renderContentItem(item, host, context),
          renderRun: (item, host, part) => renderRunBoundary(item, host, context, part),
          onExpandRun: async id => {
            const response = await fetch('/api/sessions/timeline/read', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ session_id: 'fixture', agent_id: 'main', run_id: id }),
            });
            if (!response.ok) throw new Error(`Unexpected timeline response: ${response.status}`);
            const { run, items } = await response.json();
            const [entry, ...entries] = sessionTimelineEntries([run, ...items]);
            sync.ingestRun({ rev: entry.rev, run: entry, items: entries });
          },
        },
      });
      const dispose = view.mount(document.querySelector('#timeline'));
      window.__terminalOrder = { store, sync, dispose, app };
    });
    const ingest = timeline => page.evaluate(timeline => window.__terminalOrder.sync.docs({ timeline }, { kind: 'incremental' }), timeline);
    const snapshot = () => page.evaluate(() => window.__terminalOrder.store.state.nodes.map(node => ({
      key: node.key, kind: node.kind, pin: node.pin === true, runKey: node.runKey,
    })));
    const assertProjection = async () => {
      const nodes = await snapshot();
      assert.deepEqual(nodes.filter(node => node.runKey === 'interrupted').map(node => node.key),
        ['mcp-warning', 'old-answer', 'followup-input', 'later-thinking'], `${mode}: stable source order`);
      assert.equal(nodes.find(node => node.key === 'old-answer').pin, false, `${mode}: old answer must not be pinned`);
    };
    const warningTitle = page.getByRole('button', { name: /部分 MCP 工具源不可用/ });
    const warningReason = page.getByText('准备超时', { exact: true });
    const oldText = page.getByText(oldAnswer.payload.content, { exact: true });
    const inputText = page.getByText(input.payload.messages[0].content, { exact: true });
    const thoughtText = page.getByText(thought.payload.reasoning, { exact: true });
    const finalText = page.getByText(finalAnswer.payload.content, { exact: true });
    const footerStatus = page.getByText('已被用户停止', { exact: true });
    const assertVisibleOrder = async () => {
      const texts = [warningTitle, oldText, inputText, thoughtText];
      for (const text of texts) await text.waitFor({ state: 'visible' });
      const bounds = await Promise.all(texts.map(text => text.boundingBox()));
      assert.ok(bounds.every(Boolean), `${mode}: all four entries have visible geometry`);
      assert.ok(bounds.slice(1).every((rect, index) => bounds[index].y + bounds[index].height <= rect.y),
        `${mode}: visible warning -> answer -> input -> thinking order: ${JSON.stringify(bounds)}`);
    };

    if (mode === 'incremental') {
      await ingest([running, mcpWarning]);
      await warningTitle.waitFor({ state: 'visible' });
      await ingest([oldAnswer]);
      await oldText.waitFor({ state: 'visible' });
      assert.equal((await snapshot()).find(node => node.key === 'old-answer').pin, false,
        'even a running run with an answer at its current tail must not pin it');
      await ingest([input, thought]);
      await assertProjection();
      await assertVisibleOrder();
      await page.evaluate(detail => window.__terminalOrder.sync.ingestRun(detail), detail);
    } else {
      // The actual tail is thinking, so the terminal summary has no answer. The follow-up
      // input is not a run trigger and is loaded only with the complete detail on expansion.
      await page.evaluate(({ run, warning }) => window.__terminalOrder.sync.ingestPage({
        rev: 2, runs: [{ run, items: [warning] }],
      }), { run: ended, warning: mcpWarning });
    }
    if (mode === 'history') {
      assert.deepEqual((await snapshot()).map(node => ({ key: node.key, kind: node.kind })),
        [{ key: 'interrupted', kind: 'run' }, { key: 'mcp-warning', kind: 'notice' }], 'history summary includes the durable MCP warning');
      assert.equal(await oldText.count(), 0, 'history summary must not expose an older non-tail answer');
    } else {
      await assertProjection();
    }
    const workHead = page.locator('[aria-expanded]').filter({ hasText: '工作耗时' });
    const collapsed = workHead.and(page.locator('[aria-expanded="false"]'));
    await collapsed.waitFor();
    await oldText.waitFor({ state: 'hidden' });
    await inputText.waitFor({ state: 'hidden' });
    await thoughtText.waitFor({ state: 'hidden' });
    await footerStatus.waitFor({ state: 'visible' });
    assert.deepEqual(requests, [], `${mode}: no eager detail request`);
    await warningTitle.waitFor({ state: 'hidden' });
    const clickWithArrowMotion = (trigger, selector) => trigger.evaluate(async (element, arrowSelector) => {
      const arrow = arrowSelector ? element.querySelector(arrowSelector) : element;
      const pseudo = arrowSelector ? null : '::after';
      const initial = getComputedStyle(arrow, pseudo).transform;
      element.click();
      // Let Vue apply the disclosure state before flushing the transition styles.
      await Promise.resolve();
      getComputedStyle(arrow, pseudo).transform;
      const rotation = arrow.getAnimations({ subtree: true }).find(animation => animation.transitionProperty === 'transform');
      await rotation?.finished;
      return { animated: Boolean(rotation), initial, settled: getComputedStyle(arrow, pseudo).transform };
    }, selector);
    const rotated = 'matrix(0, 1, -1, 0, 0, 0)';
    assert.deepEqual(await clickWithArrowMotion(collapsed, null),
      { animated: true, initial: 'none', settled: rotated });
    await assertVisibleOrder();
    await warningReason.waitFor({ state: 'hidden' });
    const warningStyle = () => warningTitle.evaluate(async button => {
      const style = getComputedStyle(button);
      void style.color;
      await Promise.all(button.getAnimations().map(animation => animation.finished));
      return { background: style.backgroundColor, color: style.color, underline: style.textDecorationLine };
    });
    await page.mouse.move(0, 0);
    const idleStyle = await warningStyle();
    await warningTitle.hover();
    const hoverStyle = await warningStyle();
    assert.notEqual(hoverStyle.color, idleStyle.color, 'the warning text highlights on hover');
    assert.equal(hoverStyle.background, 'rgba(0, 0, 0, 0)', 'the warning header stays transparent on hover');
    assert.equal(hoverStyle.underline, 'none');
    await page.mouse.move(0, 0);
    assert.deepEqual(await warningStyle(), idleStyle, 'the hover highlight clears when the pointer leaves');
    assert.deepEqual(await clickWithArrowMotion(warningTitle, '.tool-row-arrow'),
      { animated: true, initial: 'none', settled: rotated });
    await warningReason.waitFor({ state: 'visible' });
    const resultStyle = await warningReason.evaluate(reason => {
      const style = getComputedStyle(reason.closest('dl'));
      return { background: style.backgroundColor, radius: parseFloat(style.borderTopLeftRadius) };
    });
    assert.notEqual(resultStyle.background, 'rgba(0, 0, 0, 0)', 'warning details use a result surface');
    assert.ok(resultStyle.radius > 0, 'warning details have rounded corners');
    assert.deepEqual(await clickWithArrowMotion(warningTitle, '.tool-row-arrow'),
      { animated: true, initial: rotated, settled: 'none' });
    await warningReason.waitFor({ state: 'hidden' });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.deepEqual(await clickWithArrowMotion(warningTitle, '.tool-row-arrow'),
      { animated: false, initial: 'none', settled: rotated });
    await warningReason.waitFor({ state: 'visible' });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(await warningTitle.count(), 1, `${mode}: expanding the run shows one MCP warning`);
    if (mode === 'history') {
      await page.waitForFunction(() => window.__terminalOrder.store.state.nodes.find(node => node.kind === 'run')?.loadState === 'complete');
      assert.equal(requests.length, 1, 'history expansion fetches exactly one run detail');
    }
    await assertProjection();
    // The call-level stopped_by on the fragments must not add a per-card status row: an interrupted
    // round states the stop once, in the run footer.
    await thoughtText.click();
    await thoughtText.waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('status').count(), 0, `${mode}: fragments carry no extra stop status`);
    assert.equal(await page.getByText(/^(被用户停止|被主代理停止)$/).count(), 0,
      `${mode}: neither user nor parent fragment stop label follows the answer or the thinking`);
    await footerStatus.waitFor({ state: 'visible' });
    const thinkingBounds = await thoughtText.boundingBox(), footerBounds = await footerStatus.boundingBox();
    assert.ok(footerBounds.y > thinkingBounds.y, `${mode}: run stop status remains below the thinking`);

    const beforeDuplicate = await snapshot();
    await ingest([thought, ended, input, oldAnswer, mcpWarning, ended, thought]);
    assert.deepEqual(await snapshot(), beforeDuplicate, `${mode}: replayed docs preserve identities, pin state and order`);
    await assertVisibleOrder();
    assert.equal(await oldText.count(), 1, `${mode}: replay cannot duplicate the answer`);
    assert.equal(await footerStatus.count(), 1, `${mode}: one run-level stop status survives replay`);

    await page.evaluate(({ run, answer }) => window.__terminalOrder.sync.ingestRun({ rev: 1, run, items: [answer] }),
      { run: finalRun, answer: finalAnswer });
    await finalText.waitFor({ state: 'visible' });
    const nodes = await snapshot();
    assert.equal(nodes.find(node => node.key === 'final-answer').pin, true, 'finished tail answer stays pinned');
    assert.equal(nodes.find(node => node.key === 'old-answer').pin, false, 'another run cannot pin the old answer');
    await page.locator('[aria-expanded="false"]').filter({ hasText: '工作耗时' }).waitFor();
    assert.equal(await finalText.count(), 1, 'tail answer remains visible outside its collapsed process');
    await assertVisibleOrder();

    const lateThought = entry('final-late-thinking', 'model.call.reasoning', {
      reasoning: '补到的后续思考：这轮仍有更晚内容。',
    }, 12, 'final');
    await ingest([lateThought]);
    const afterLateDocs = await snapshot();
    assert.equal(afterLateDocs.find(node => node.key === 'final-answer').pin, false,
      'later docs revoke an already displayed tail answer pin');
    assert.deepEqual(afterLateDocs.filter(node => node.runKey === 'final').map(node => node.key),
      ['final-answer', 'final-late-thinking'], 'late docs preserve final run answer -> thinking order');
    await finalText.waitFor({ state: 'hidden' });
    await page.locator('[aria-expanded="false"]').filter({ hasText: '工作耗时' }).click();
    const lateThoughtText = page.getByText(lateThought.payload.reasoning, { exact: true });
    await finalText.waitFor({ state: 'visible' });
    await lateThoughtText.waitFor({ state: 'visible' });
    const finalBounds = await finalText.boundingBox(), lateBounds = await lateThoughtText.boundingBox();
    assert.ok(finalBounds.y + finalBounds.height <= lateBounds.y,
      'expanded final run displays the former pinned answer before its later thinking');
    assert.equal(await finalText.count(), 1, 'revoking the pin cannot duplicate the answer');
    const expandedWork = workHead.and(page.locator('[aria-expanded="true"]')).first();
    assert.deepEqual(await clickWithArrowMotion(expandedWork, null),
      { animated: true, initial: rotated, settled: 'none' });
    await warningTitle.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, [], `${mode}: no browser page errors`);
    assert.equal(requests.length, mode === 'history' ? 1 : 0, `${mode}: no unexpected API requests`);
    console.log(`PASS terminal answer order (${mode}): MCP warning order and visibility, answer/input/thinking order, interrupted collapse/expand, no fragment stop label, footer retained, duplicate docs, final tail answer retained then unpinned by later docs`);
    await page.evaluate(() => { window.__terminalOrder.dispose(); window.__terminalOrder.app.unmount(); });
    await page.close();
  }
} finally {
  await browser.close();
}
