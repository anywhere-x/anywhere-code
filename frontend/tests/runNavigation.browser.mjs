// Real ChatSkeletonTimeline + SDK with isolated HTTP/SSE fixtures; no product data writes.
import assert from "node:assert/strict";
import { installObservationFixture, observationItem, observationOpening, waitForObservationSubscription } from "./fixtures/sessionObservation.mjs";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const { initial } = JSON.parse(await readFile(new URL("./fixtures/timeline-sse-mix.json", import.meta.url), "utf8"));
const entry = (key, kind, payload, seq, runId) => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev: 1, run_id: runId, step: 1, replaces: [] });
const round = (id, seq, running = false) => ({
  run: entry(id, "run", { title: id, started_at: seq, fork_to_seq: seq + 2, trigger_entry_key: `input-${id}`, trigger: { kind: "user_message", request_id: `request-${id}` }, ...(running ? {} : { outcome: "completed", ended_at: seq + 1 }) }, seq + 1, id),
  items: [entry(`input-${id}`, "input.received", { request_id: `request-${id}`, messages: [{ role: "user", content: `问题 ${id}` }] }, seq, id), entry(`answer-${id}`, "model.call.content", { content: `回答 ${id}\n\n` + Array.from({ length: 15 }, (_, i) => `段落 ${i}：用于验证滚动定位及阅读状态。`).join("\n\n") }, seq + 2, id)],
});
const rounds = [round("one", 10), round("two", 20), round("three", 30, true)];
const old = round("older", 1);
const switched = round("switched", 40);
const crowded = Array.from({ length: 60 }, (_, index) => round(`crowded-${index}`, 100 + index * 10));
const compactRun = (id, seq, outcome) => ({
  run: entry(id, "run", { started_at: seq, ...(outcome ? {
    outcome: "completed", ended_at: seq + 1,
    stop_reason: { kind: "compaction_done", text: "Context compaction finished." },
  } : {}) }, seq, id),
  items: outcome ? [entry(`card-${id}`, "context.compaction", {
    outcome, trigger: "manual", ...(outcome === "skipped" ? { reason: "Context fits within the reserve budget." } : { summary: "Compacted history" }),
  }, seq + 1, id)] : [],
});
const olderCompaction = compactRun("older-compaction", 35, "completed");
const pastCompaction = compactRun("past-compaction", 40, "skipped");
const reconnectCompaction = compactRun("reconnect-compaction", 45, "failed");
const liveCompaction = compactRun("live-compaction", 60);
const terminalCompaction = compactRun("live-compaction", 60, "completed");
terminalCompaction.run.last_seq = 62;
let compactionPageReads = 0;
const mixedCompaction = round("mixed-compaction", 50);
mixedCompaction.items.splice(1, 0, entry("card-mixed-compaction", "context.compaction", {
  outcome: "completed", trigger: "threshold", summary: "Compaction within a normal run",
}, 51, "mixed-compaction"));
const requests = [], errors = [], unexpected = [];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  await page.route(`${origin}/run-navigation-contract`, route => route.fulfill({ contentType: "text/html", body: '<html><body style="margin:0"><div id="root"></div></body></html>' }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const body = route.request().postDataJSON() || {};
    requests.push({ path, body });
    const json = value => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    if (path.endsWith("/sessions/timeline/read")) {
      assert.equal(body.agent_id, "main");
      const observe = entries => entries.map(entry => observationItem(entry, "main"));
      const pageItems = groups => observe(groups.flatMap(({ run, items }) => [run, ...items]));
      const runDetail = ({ run, items }) => ({ run: observationItem(run, "main"), items: observe(items) });
      if (body.session_id === "compaction-fixture") {
        const detail = [olderCompaction, pastCompaction, reconnectCompaction, mixedCompaction, terminalCompaction]
          .find(({ run }) => run.run_id === body.run_id);
        if (detail) return json(runDetail(detail));
        if (!body.run_id) {
          const summary = ({ run }) => ({ run, items: [] });
          if (body.before != null) return json({ before: null, items: pageItems([summary(olderCompaction)]) });
          const reconnect = ++compactionPageReads > 1;
          return json(observationOpening(body.session_id, "main", {
            agent: initial.agent, before: "older-compaction-page",
            items: pageItems([summary(pastCompaction), ...(reconnect ? [summary(reconnectCompaction)] : []),
              mixedCompaction, reconnect ? terminalCompaction : liveCompaction]),
          }));
        }
      }
      const visible = body.session_id === "other" ? [switched] : body.session_id === "crowded" ? crowded : rounds;
      if (body.run_id) {
        const found = [...visible, old].find(row => row.run.run_id === body.run_id);
        assert.ok(found, `Unexpected Run detail for ${body.session_id}/${body.run_id}`);
        return json(runDetail(found));
      }
      if (body.before !== undefined) return json({ before: null, items: pageItems([old]) });
      return json(observationOpening(body.session_id, "main", {
        agent: initial.agent, before: body.session_id === "other" ? null : "older-run-page",
        items: pageItems(visible),
      }));
    }
    unexpected.push(path);
    return route.fulfill({ status: 501, contentType: "application/json", body: JSON.stringify({ error: "unexpected fixture request" }) });
  });
  const questionRunId = 'question-layout-run';
  const questionTitle = '确认发布窗口';
  const questionAnswer = '周三维护窗口';
  const questionOpening = observationOpening('question-layout', 'main', {
    runId: questionRunId,
    items: [
      entry(questionRunId, 'run', { started_at: 10 }, 10, questionRunId),
      entry('tool:question-layout', 'tool.ended', {
        call_id: 'question-layout', name: 'anywhere.ask_user_question', outcome: 'completed',
        arguments: { question: questionTitle },
        wait_result: { outcome: 'resolved', result: { content: questionAnswer } },
      }, 11, questionRunId),
    ].map(item => observationItem(item, 'main')),
  });
  await installObservationFixture(page, [questionOpening]);
  await page.goto(`${origin}/run-navigation-contract`);
  await page.evaluate(async () => {
    await Promise.all([
      import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'),
      import('/node_modules/element-plus/dist/index.css'),
    ]);
    const { createApp, h, ref } = await import("/node_modules/.vite/deps/vue.js");
    const { createPinia } = await import("/node_modules/.vite/deps/pinia.js");
    const { default: Timeline } = await import("/src/components/chat/ChatSkeletonTimeline.vue");
    const timelineModule = await (await fetch('/src/components/chat/ChatSkeletonTimeline.vue')).text();
    const renderModuleUrl = timelineModule.match(/from "([^\"]*\/view\/vueRender\.ts[^\"]*)"/)[1];
    const { setRenderPinia, setAppContext } = await import(renderModuleUrl);
    const timeline = ref(), session = ref("fixture"), stuck = ref(true), focusSeq = ref();
    const app = createApp({ setup: () => () => {
      const detachedScrollbar = session.value === 'question-layout';
      return h('main', { style: `display:flex;height:600px;width:900px;${detachedScrollbar ? '--timeline-scrollbar-gutter: var(--space-3);padding-right: var(--timeline-scrollbar-gutter)' : ''}` }, [
        h(Timeline, { key: session.value, sessionId: session.value, agentId: 'main', showRunNavigation: true, detachedScrollbar, focusSeq: focusSeq.value, ref: timeline, onStickChange: value => { stuck.value = value; } }),
      ]);
    } });
    const pinia = createPinia(); app.use(pinia);
    app.use((await import("/src/i18n/index.ts")).i18n);
    // Isolated entry mount roots must receive the same translation surface as the product app.
    app.config.globalProperties.$t = (await import("/src/composables/useLocale.ts")).t;
    setRenderPinia(pinia); setAppContext(app._context);
    app.mount("#root");
    window.__nav = { app, timeline, session, stuck, focusSeq };
  });
  const nav = page.getByRole("navigation", { name: "运行轮次导航" });
  const buttons = nav.getByRole("button");
  async function assertCenteredRail(compact = true) {
    const layout = await nav.evaluate(rail => {
      const bounds = rail.getBoundingClientRect();
      const parent = rail.closest('.timeline-shell').getBoundingClientRect();
      const markers = [...rail.querySelectorAll('button')].map(button => button.getBoundingClientRect());
      return {
        railCenter: (bounds.top + bounds.bottom) / 2,
        parentCenter: (parent.top + parent.bottom) / 2,
        top: bounds.top, bottom: bounds.bottom, parentTop: parent.top, parentBottom: parent.bottom,
        markerCenter: (markers[0].top + markers.at(-1).bottom) / 2,
        markerSpan: markers.at(-1).bottom - markers[0].top,
        compactSpan: markers.reduce((sum, marker) => sum + marker.height, 0),
      };
    });
    assert.ok(Math.abs(layout.railCenter - layout.parentCenter) <= 1, `rail viewport stays vertically centered: ${JSON.stringify(layout)}`);
    assert.ok(layout.top >= layout.parentTop - 1 && layout.bottom <= layout.parentBottom + 1, 'navigation stays inside the conversation region');
    if (compact) {
      assert.ok(Math.abs(layout.markerCenter - layout.parentCenter) <= 1, `the entire marker group stays vertically centered: ${JSON.stringify(layout)}`);
      assert.ok(layout.markerSpan <= layout.compactSpan + 1, 'a short marker group must not stretch across the conversation height');
    }
  }
  await buttons.nth(2).waitFor();
  assert.equal(await buttons.count(), 3, "one marker per real run");
  await assertCenteredRail();
  await page.evaluate(() => { document.querySelector('#root > main').style.height = '360px'; });
  await assertCenteredRail();
  await page.evaluate(() => { document.querySelector('#root > main').style.height = '600px'; });
  await assertCenteredRail();
  assert.match(await buttons.nth(2).getAttribute('aria-label'), /进行中/);
  await buttons.nth(1).hover();
  const preview = page.getByRole("tooltip").filter({ hasText: "问题 two" });
  await preview.waitFor();
  await preview.getByText("最终结果", { exact: true }).waitFor();
  assert.match(await preview.innerText(), /回答 two/);
  const previewColors = () => preview.evaluate(el => ({ background: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color }));
  const light = await previewColors();
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForFunction(light => {
    const el = [...document.querySelectorAll('[role="tooltip"]')].find(el => el.textContent.includes('问题 two'));
    return el && getComputedStyle(el).backgroundColor !== light.background && getComputedStyle(el).color !== light.color;
  }, light);
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.waitForFunction(() => {
    const ticks = [...document.querySelector('nav[aria-label="运行轮次导航"]').querySelectorAll('button > span')];
    return ticks.length === 3 && Math.abs(ticks[1].getBoundingClientRect().width - 24) < .2 && ticks[0].getBoundingClientRect().width >= 12.8 && ticks[2].getBoundingClientRect().width >= 12.8;
  });
  await page.evaluate(() => {
    window.__navScrolls = [];
    const original = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function(options) {
      if (this.dataset.hvKey) window.__navScrolls.push({ key: this.dataset.hvKey });
      return original.call(this, options);
    };
    window.__navTrajectory = [];
    const started = performance.now();
    const scroller = document.querySelector('.skeleton-timeline');
    function sample(now) {
      window.__navTrajectory.push({ at: now - started, top: scroller.scrollTop });
      if (now - started < 500) requestAnimationFrame(sample);
      else window.__navTrajectoryDone = true;
    }
    requestAnimationFrame(sample);
  });
  await buttons.nth(1).click();
  await page.waitForFunction(() => {
    const scroller = document.querySelector(".skeleton-timeline");
    const target = [...scroller.querySelectorAll('[data-hv-key]')].find(el => el.dataset.hvKey === "input-two");
    const top = target?.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    return top >= 20 && top <= 30 && window.__nav.stuck.value === false;
  }).catch(async error => {
    console.error('pageerrors', errors);
    console.error(JSON.stringify(await page.evaluate(() => ({ stuck: window.__nav.stuck.value, scrollTop: document.querySelector('.skeleton-timeline').scrollTop })), null, 2));
    throw error;
  });
  await page.waitForFunction(() => window.__navTrajectoryDone);
  const trajectory = await page.evaluate(() => window.__navTrajectory);
  assert.ok(new Set(trajectory.map(frame => Math.round(frame.top))).size > 4, 'click should visibly animate through intermediate scroll positions');
  await page.waitForFunction(() => document.querySelector('nav[aria-label="运行轮次导航"] button:nth-child(2)')?.getAttribute("aria-current") === "true");
  const position = await page.evaluate(() => {
    const scroller = document.querySelector(".skeleton-timeline");
    const target = [...scroller.querySelectorAll('[data-hv-key]')].find(el => el.dataset.hvKey === "input-two");
    return { top: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top, stuck: window.__nav.stuck.value, scrollTop: scroller.scrollTop };
  });
  assert.ok(position.top >= 20 && position.top <= 30, `clicked input should align near 24px: ${JSON.stringify(position)}`);
  assert.equal(position.stuck, false, "navigation must release bottom follow");
  assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), "none", "programmatic navigation focus should have no outline border");
  // A subsequent streamed update must leave the reader at the chosen round.
  const completedReason = '正常完成携带的结束原因应隐藏';
  const ended = { ...rounds[2].run, rev: 2, payload: { ...rounds[2].run.payload, outcome: "completed", ended_at: 35, stop_reason: { kind: 'completed', text: completedReason } } };
  await page.evaluate(item => window.__observationFixture.update("fixture", { upsert_items: [item] }),
    observationItem({ ...ended, last_seq: 34 }, "main"));
  await buttons.nth(2).hover();
  const thirdPreview = page.getByRole("tooltip").filter({ hasText: "问题 three" });
  await thirdPreview.getByText("已完成", { exact: true }).waitFor();
  await thirdPreview.getByText("最终结果", { exact: true }).waitFor();
  assert.match(await thirdPreview.innerText(), /回答 three/);
  assert.equal(await thirdPreview.getByText('结束原因', { exact: true }).count(), 0, 'completed preview must omit the reason section even when the engine supplies one');
  assert.equal(await thirdPreview.getByText(completedReason, { exact: true }).count(), 0);
  const failureReason = '模型请求失败：测试服务不可用';
  const failed = { ...ended, rev: 3, payload: { ...ended.payload, outcome: 'failed', stop_reason: { kind: 'failed', text: failureReason } } };
  await page.evaluate(item => window.__observationFixture.update("fixture", { upsert_items: [item] }),
    observationItem({ ...failed, last_seq: 35 }, "main"));
  await thirdPreview.getByText('失败', { exact: true }).waitFor();
  await thirdPreview.getByText('结束原因', { exact: true }).waitFor();
  await thirdPreview.getByText(failureReason, { exact: true }).waitFor();
  assert.equal(await buttons.count(), 3);
  const after = await page.evaluate(() => ({ top: document.querySelector(".skeleton-timeline").scrollTop, stuck: window.__nav.stuck.value }));
  assert.equal(after.stuck, false);
  assert.ok(Math.abs(after.top - position.scrollTop) < 30, `SSE update must not pull navigation back to bottom: before=${position.scrollTop}, after=${after.top}`);
  assert.match(await nav.locator('[aria-current="true"]').getAttribute('aria-label'), /问题 two/);
  await page.evaluate(() => window.__nav.timeline.value.loadOlder());
  await page.waitForFunction(() => document.querySelector('nav[aria-label="运行轮次导航"]').querySelectorAll("button").length === 4);
  assert.match(await buttons.first().getAttribute("aria-label"), /问题 older/);
  assert.ok(requests.some(request => request.body.before !== undefined));
  // A smooth scroll must not reset the pending keyboard cursor between repeated page keys.
  await buttons.nth(2).click(); // two, after the older history run was prepended
  await page.keyboard.press('PageDown');
  await page.keyboard.press('PageUp');
  await page.keyboard.press('PageUp');
  const keyTargets = await page.evaluate(() => window.__navScrolls.slice(-4).map(call => call.key));
  assert.deepEqual(keyTargets, ['input-two', 'input-three', 'input-two', 'input-one']);
  await page.waitForFunction(() => {
    const nav = document.querySelector('nav[aria-label="运行轮次导航"]');
    return [...nav.querySelectorAll('button')].some(button => button.getAttribute('aria-current') === 'true' && button.getAttribute('aria-label').includes('问题 one'));
  });
  // Manual wheel reading resets the pending cursor; the next page key starts from the visible run.
  await buttons.nth(2).click();
  await page.keyboard.press('PageDown'); // pending cursor now points at three
  await page.waitForFunction(() => {
    const scroller = document.querySelector('.skeleton-timeline');
    const target = document.activeElement;
    return target?.dataset.hvKey === 'input-three' && Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24) < 2;
  });
  const wheelDelta = await page.evaluate(() => {
    const scroller = document.querySelector('.skeleton-timeline');
    const target = [...scroller.querySelectorAll('[data-hv-key]')].find(el => el.dataset.hvKey === 'input-two');
    return target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24;
  });
  await page.mouse.move(500, 300);
  await page.mouse.wheel(0, wheelDelta);
  await page.waitForFunction(() => [...document.querySelector('nav[aria-label="运行轮次导航"]').querySelectorAll('button')].some(button => button.getAttribute('aria-current') === 'true' && button.getAttribute('aria-label').includes('问题 two')));
  await page.keyboard.press('PageUp');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.hvKey), 'input-one', 'manual reading resets keyboard navigation to visible round');
  await page.evaluate(() => {
    const host = document.querySelector('main');
    const textarea = document.createElement('textarea'); textarea.setAttribute('aria-label', '测试编辑器'); host.append(textarea);
    const editable = document.createElement('div'); editable.contentEditable = 'true'; editable.setAttribute('aria-label', '测试富文本'); editable.textContent = '编辑内容'; host.append(editable);
    const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
    const button = document.createElement('button'); button.textContent = '测试对话框'; dialog.append(button); host.append(dialog);
    window.__navIgnored = [];
    for (const target of [textarea, editable, button]) {
      target.addEventListener('keydown', event => window.__navIgnored.push({ key: event.key, prevented: event.defaultPrevented }));
    }
  });
  const beforeEditors = await page.evaluate(() => window.__navScrolls.length);
  for (const target of [page.getByRole('textbox', { name: '测试编辑器' }), page.getByLabel('测试富文本'), page.getByRole('button', { name: '测试对话框' })]) {
    await target.focus();
    await page.keyboard.press('PageUp');
    await page.keyboard.press('PageDown');
  }
  assert.equal(await page.evaluate(() => window.__navScrolls.length), beforeEditors, 'editors and dialogs retain native page keys');
  assert.deepEqual(await page.evaluate(() => window.__navIgnored.map(event => event.prevented)), Array(6).fill(false));
  await page.getByRole('main').evaluate(host => {
    for (const child of host.querySelectorAll('[aria-label="测试编辑器"], [aria-label="测试富文本"], [role="dialog"]')) child.remove();
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await buttons.nth(2).click();
  assert.ok(await page.evaluate(() => {
    const scroller = document.querySelector('.skeleton-timeline');
    const target = document.activeElement;
    return target.dataset.hvKey === 'input-two' && Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 24) < 2;
  }), 'reduced motion should position immediately without animation');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // The same route-driven focus used when returning from a fork targets the source run footer.
  await page.evaluate(() => { window.__nav.focusSeq.value = 22; });
  await page.waitForFunction(() => document.activeElement?.dataset.hv === 'run-block-foot');
  assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'none', 'fork source footer focus should have no outline border');
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-hv="run-block"]').dataset.hvRun), 'two');
  await page.evaluate(() => { window.__nav.focusSeq.value = undefined; window.__nav.session.value = "other"; });
  await page.waitForFunction(() => {
    const buttons = document.querySelector('nav[aria-label="运行轮次导航"]')?.querySelectorAll("button");
    return buttons?.length === 1 && buttons[0].getAttribute("aria-label").includes("问题 switched");
  });
  await assertCenteredRail();
  await page.evaluate(() => { window.__nav.session.value = 'crowded'; });
  await page.waitForFunction(() => document.querySelector('nav[aria-label="运行轮次导航"]')?.querySelectorAll('button').length === 60);
  await assertCenteredRail(false);
  await nav.hover();
  const messageTop = await page.locator('.skeleton-timeline').evaluate(el => el.scrollTop);
  await nav.evaluate(el => { el.scrollTop = 0; });
  await page.mouse.wheel(0, 300);
  await page.waitForFunction(() => document.querySelector('nav[aria-label="运行轮次导航"]').scrollTop > 0);
  assert.equal(await page.locator('.skeleton-timeline').evaluate(el => el.scrollTop), messageTop, 'overflowing rail scrolls independently of messages');
  await buttons.first().click();
  await page.waitForFunction(() => document.activeElement?.dataset.hvKey === 'input-crowded-0');
  await buttons.last().click();
  await page.waitForFunction(() => document.activeElement?.dataset.hvKey === 'input-crowded-59');

  await page.evaluate(() => { window.__nav.session.value = 'compaction-fixture'; });
  const past = page.locator('[data-hv-run="past-compaction"]');
  const active = page.locator('[data-hv-run="live-compaction"]');
  const mixed = page.locator('[data-hv-run="mixed-compaction"]');
  const skippedCard = past.getByRole('button', { name: '上下文未超出预留预算，已跳过压缩。', exact: true });
  await skippedCard.waitFor();
  assert.equal((await skippedCard.innerText()).trim(), '上下文未超出预留预算，已跳过压缩。');
  assert.equal(requests.filter(({ body }) => body.run_id === 'past-compaction').length, 1, 'history retrieves the omitted compaction result once');
  assert.equal(await past.getByText(/^工作耗时：/).count(), 0);
  assert.equal(await past.getByRole('button', { name: '复制回复' }).count(), 0);
  await mixed.getByRole('button', { name: '复制回复' }).waitFor();
  await mixed.getByText(/^工作耗时：/).click();
  const automaticCard = mixed.getByRole('button', { name: '上下文压缩完成', exact: true });
  await automaticCard.waitFor();
  assert.equal((await automaticCard.innerText()).trim(), '上下文压缩完成');

  await waitForObservationSubscription(page, 'compaction-fixture', 1, 'main');
  await page.evaluate(upsert_items => window.__observationFixture.update("compaction-fixture", { upsert_items }),
    [terminalCompaction.run, ...terminalCompaction.items].map(item => observationItem(item, "main")));
  await active.getByText('上下文压缩完成', { exact: true }).waitFor();
  assert.equal(await active.getByText(/^工作耗时：/).count(), 0);
  assert.equal(await active.getByRole('button', { name: '复制回复' }).count(), 0);
  assert.equal(requests.some(({ body }) => body.run_id === 'live-compaction'), false, 'a result delivered by SSE needs no detail read');

  await page.evaluate(() => window.__nav.timeline.value.loadOlder());
  const older = page.locator('[data-hv-run="older-compaction"]');
  await older.getByRole('button', { name: '上下文压缩完成', exact: true }).click();
  await older.getByText('Compacted history', { exact: true }).waitFor();
  assert.equal(await older.getByText(/^工作耗时：/).count(), 0);
  assert.equal(await older.getByRole('button', { name: '复制回复' }).count(), 0);

  await page.evaluate(() => window.__nav.timeline.value.reconnect());
  const reconnected = page.locator('[data-hv-run="reconnect-compaction"]');
  await reconnected.getByRole('button', { name: '上下文压缩失败', exact: true }).waitFor();
  assert.equal(await reconnected.getByText(/^工作耗时：/).count(), 0);
  assert.equal(await reconnected.getByRole('button', { name: '复制回复' }).count(), 0);
  // Manual reconnect starts a new opening. It again needs the detail for the
  // past summary, while the result already present on the new screen is complete enough to display.
  for (const [runId, reads] of [['past-compaction', 2], ['older-compaction', 1], ['reconnect-compaction', 1], ['live-compaction', 0]]) {
    assert.equal(requests.filter(({ body }) => body.run_id === runId).length, reads, `${runId}: detail reads across both openings`);
  }
  console.log('PASS compaction-only runs show their card without a work panel or footer in history, SSE, pagination and reconnect');

  await page.evaluate(() => { window.__nav.session.value = 'question-layout'; });
  const disclosure = page.getByRole('region', { name: '问题与回答' }).getByRole('button', { name: new RegExp(questionTitle) });
  await disclosure.click();
  const questionBodyId = await disclosure.getAttribute('aria-controls');
  const questionBody = page.locator(`[id="${questionBodyId}"]`);
  await questionBody.getByText(questionAnswer, { exact: true }).waitFor();
  for (const width of [420, 1100]) {
    await page.getByRole('main').evaluate((main, width) => { main.style.width = `${width}px`; }, width);
    const [pane, card, rail] = await Promise.all([page.getByRole('main').boundingBox(), questionBody.boundingBox(), nav.boundingBox()]);
    assert.ok(pane && card && rail);
    const leftGap = card.x - pane.x;
    const rightGap = pane.x + pane.width - card.x - card.width;
    assert.ok(Math.abs(leftGap - rightGap) < 1, `question body has equal side gutters at ${width}px (left ${leftGap}px, right ${rightGap}px)`);
    assert.ok(card.x >= rail.x + rail.width, 'the expanded body clears the left navigation rail');
  }

  await page.evaluate(() => window.__nav.app.unmount());
  await page.waitForFunction(() => window.__observationFixture.activeSubscriptions() === 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  console.log("PASS run navigation: real timeline/API/SSE, one marker per run, hover widths, theme/question/final-result preview, animated click alignment/highlight, follow release, completion/history/session switch, repeated page keys, manual wheel reset, editor/dialog exclusions, reduced motion, fork footer focus without outline and stream teardown");
} finally { await browser.close(); }
