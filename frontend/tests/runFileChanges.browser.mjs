import { observationItem } from "./fixtures/sessionObservation.mjs";
// Real TimelineSync -> policy -> ConversationStore/View -> product renderers; isolated detail fixtures only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const entry = (key, kind, payload, seq, runId = 'changed') => ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev: 1, run_id: runId, step: 1, replaces: [] });
const run = (id, seq, ended = false) => entry(id, 'run', { title: id, started_at: 1700000000, ...(ended ? { outcome: 'completed', ended_at: 1700000002 } : {}) }, seq, id);
const tool = (key, path, added, removed, patch, seq, extra = {}) => entry(key, 'tool.ended', {
  name: 'Edit', call_id: key, outcome: 'completed', arguments: { path, old_text: 'planned-old', new_text: 'planned-new' },
  message: { role: 'tool', content: 'applied' },
  file_change: { path, change: 'modified', added, removed, patch, patch_truncated: false }, ...extra,
}, seq);
const paths = ['src/main.ts', 'src/界面.vue', 'docs/guide.md', 'package.json', 'notes.txt'];
const tools = [
  tool('edit-first', paths[0], 3, 1, '@@ -1 +1,3 @@\n-before-first\n+after-first\n+second-line\n+third-line', 11),
  tool('edit-reverse', paths[0], 1, 3, '@@ -1,3 +1 @@\n-after-first\n-second-line\n-third-line\n+before-first', 12),
  tool('write-vue', paths[1], 2, 0, '@@ -0,0 +1,2 @@\n+<template>界面</template>\n+<!-- written-vue -->', 13, { name: 'Write' }),
  tool('edit-doc', paths[2], 1, 1, '@@ -1 +1 @@\n-old-guide\n+new-guide', 14),
  tool('edit-json', paths[3], 1, 0, '@@ -0,0 +1 @@\n+{"fixture":true}', 15),
  tool('unknown-counts', paths[4], null, null, '', 16),
  tool('failed-edit', 'ignored-failure.ts', 90, 90, '', 17, { outcome: 'failed', message: { role: 'tool', is_error: true, content: 'failed' } }),
  tool('read-not-edit', 'ignored-read.ts', 90, 90, '', 18, { name: 'Read' }),
  entry('write-without-fact', 'tool.ended', { name: 'Write', call_id: 'write-without-fact', outcome: 'completed', arguments: { path: 'ignored-planned.ts', content: 'not a file change fact' }, message: { content: 'ok' } }, 19),
];
const answer = entry('final-answer', 'model.call.content', { content: '最终回答：修改已经完成。' }, 20);
const running = run('changed', 10);
const ended = { ...run('changed', 10, true), rev: 2 };
const historical = run('history', 1, true);
const historicalAnswer = entry('history-answer', 'model.call.content', { content: '历史回答：按需加载工具详情。' }, 3, 'history');
const historicalTool = { ...tool('history-edit', 'history/lazy.ts', 2, 1, '@@ -1 +1,2 @@\n-history-old\n+history-new\n+history-extra', 2), run_id: 'history' };
const requests = [], errors = [];
const executablePath = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].find(path => existsSync(path));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1100, height: 900 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/run-file-changes-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="app"></div><main id="timeline" class="skeleton-timeline" style="width:min(900px,100%);height:850px;margin:auto;box-sizing:border-box"></main></body></html>' }));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    const body = route.request().postDataJSON();
    requests.push({ path, body });
    if (path === '/api/sessions/timeline/read' && body?.run_id === 'history') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        run: observationItem(historical, 'main'),
        items: [historicalTool, historicalAnswer].map(item => observationItem(item, 'main')),
      }) });
    }
    return route.fulfill({ status: 501, body: '{"error":"unexpected fixture request"}' });
  });
  await page.goto(`${origin}/run-file-changes-contract`);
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
    const { resolveFileIconUrl } = await import('/src/utils/fileIcon.ts');
    const { provideSessionBus, SESSION_BUS_EVENTS } = await import('/src/composables/useSessionBus.ts');
    const events = [];
    let sessionBus;
    const app = createApp({ setup() {
      sessionBus = provideSessionBus();
      for (const event of [SESSION_BUS_EVENTS.openFile, SESSION_BUS_EVENTS.focusDockFiles]) {
        sessionBus.on(event, payload => events.push({ event, payload }));
      }
      return () => null;
    } }), pinia = createPinia();
    app.use(pinia); app.use((await import('/src/i18n/index.ts')).i18n); app.directive('scan', vScan);
    app.config.globalProperties.$t = t;
    app.mount('#app'); setRenderPinia(pinia); setAppContext(app._context); setLocale('zh-CN');
    const store = new ConversationStore('run-file-changes'), sync = new TimelineSync(store, chatViewPolicy);
    const display = new Map();
    const context = { sessionId: 'fixture', provides: { sessionBus }, runItems: id => store.state.nodes.filter(node => node.runKey === id) };
    const view = new ConversationView({
      store, scroll: {}, displayMemory: { get: id => display.get(id), set: (id, value) => display.set(id, value) },
      runNeedsDetail: id => store.state.nodes.find(node => node.kind === 'run' && node.runId === id)?.loadState !== 'complete',
      host: {
        renderItem: (item, host) => renderContentItem(item, host, context),
        renderRun: (item, host, part) => renderRunBoundary(item, host, context, part),
        onExpandRun: async id => {
          const response = await fetch('/api/sessions/timeline/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: 'fixture', agent_id: 'main', run_id: id }) });
          const { run, items } = await response.json();
          const [entry, ...entries] = sessionTimelineEntries([run, ...items]);
          sync.ingestRun({ rev: entry.rev, run: entry, items: entries });
        },
      },
    });
    const dispose = view.mount(document.querySelector('#timeline'));
    window.__changes = { store, sync, dispose, events, SESSION_BUS_EVENTS, resolveFileIconUrl, locale: language => { setLocale(language); sync.reproject(); },
      mountWithoutBus: async files => {
        const { default: Card } = await import('/src/components/chat/RunFileChangesCard.vue');
        const host = document.createElement('div'); host.id = 'without-session-bus'; document.body.append(host);
        const isolated = createApp(Card, { files });
        isolated.use(pinia); isolated.use((await import('/src/i18n/index.ts')).i18n);
        isolated.mount(host);
        window.__changes.disposeWithoutBus = () => { isolated.unmount(); host.remove(); };
      },
    };
  });
  const ingest = timeline => page.evaluate(timeline => window.__changes.sync.docs({ timeline }, { kind: 'incremental' }), timeline);
  const nodes = () => page.evaluate(() => window.__changes.store.state.nodes.filter(node => node.kind === 'runFileChanges'));
  // Real Custom Tool drafts are raw text; the persisted arguments instead have an input field.
  await ingest([running]);
  const preview = (rev, inputs) => page.evaluate(({ rev, inputs }) => {
    window.__changes.sync.setLive({ rev, items: Object.fromEntries(inputs.map((input, index) => {
      const id = rev === 3 ? "delete-pair" : `patch-${index}`;
      const key = `live:tool_call:${id}`;
      return [key, { key, call_id: id, index, kind: 'tool_call', name: 'apply_patch', title: 'Apply Patch',
        step: 1, run_id: 'changed', started_at: 1700000001, arguments: input }];
    })) });
  }, { rev, inputs });
  const update = '*** Begin Patch\n*** Update File: src/main.ts\n@@\n keep\n-before\n+aft';
  const create = '*** Begin Patch\n*** Add File: src/新 文件.ts\n+hello\n';
  await preview(1, [update, create]);
  const timeline = page.locator('#timeline');
  await timeline.getByText('编辑文件', { exact: true }).waitFor();
  await timeline.getByText('创建文件', { exact: true }).waitFor();
  await timeline.getByText('新 文件.ts', { exact: true }).waitFor();
  await timeline.getByText('−1', { exact: true }).waitFor();
  assert.doesNotMatch(await timeline.innerText(), /预计|Planned/i);
  const statColor = text => timeline.getByText(text, { exact: true }).first().evaluate(el => getComputedStyle(el).color);
  const pendingColors = [await statColor('+1'), await statColor('−1')];
  // Compare the visible filename baselines, not the component or DOM structure.
  const rowPitch = async (first, second) => {
    const y = text => timeline.getByText(text, { exact: true }).evaluate(el => el.getBoundingClientRect().top);
    const [a, b] = await Promise.all([y(first), y(second)]);
    return b - a;
  };
  const independentPitch = await rowPitch('main.ts', '新 文件.ts');
  assert.ok(independentPitch > 0);
  await timeline.getByText('main.ts', { exact: true }).click();
  await timeline.getByText('aft', { exact: true }).waitFor();
  await preview(2, [update + 'er\n+more\n*** End Patch', create + '*** End Patch']);
  await timeline.getByText('+2', { exact: true }).waitFor();
  await timeline.getByText('more', { exact: true }).waitFor();
  await preview(3, ['*** Begin Patch\n*** Delete File: a.txt\n*** Delete File: b.txt\n*** End Patch']);
  await timeline.getByText('b.txt', { exact: true }).waitFor();
  await timeline.getByText('新 文件.ts', { exact: true }).waitFor({ state: 'detached' });
  await timeline.getByText('main.ts', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await timeline.getByText('删除文件', { exact: true }).count(), 2);
  const batchPitch = await rowPitch('a.txt', 'b.txt');
  assert.equal(batchPitch, independentPitch, `batch files: ${batchPitch}px; independent calls: ${independentPitch}px`);
  console.log(`PASS file spacing: ${batchPitch}px between rows for both batched and independent calls`);
  assert.doesNotMatch(await timeline.innerText(), /Apply[ _]?Patch|应用补丁|Begin Patch|预计|[+−]\d/i);
  await preview(4, ['*** Begin Patch\n*** Update File: old.ts\n*** Move to: lib/new.ts\n-old\n+new\n*** Add File: sibling.ts\n+line\n*** End Patch']);
  await timeline.getByText('移动文件', { exact: true }).waitFor();
  await timeline.getByText('old.ts → new.ts', { exact: true }).waitFor();
  await timeline.getByText('sibling.ts', { exact: true }).waitFor();
  await preview(5, []);
  await timeline.getByText('old.ts → new.ts', { exact: true }).waitFor({ state: 'detached' });
  tools[0].payload = { ...tools[0].payload, name: 'apply_patch', title: 'Apply Patch', arguments: { input: update + 'er\n*** End Patch' } };
  await ingest([tools[0]]);
  await timeline.getByText('+3', { exact: true }).waitFor();
  assert.notEqual(await statColor('+3'), pendingColors[0], 'confirmed additions use the standard color');
  assert.notEqual(await statColor('−1'), pendingColors[1], 'confirmed removals use the standard color');
  assert.doesNotMatch(await timeline.innerText(), /Apply[ _]?Patch|应用补丁|预计/i);
  console.log('PASS streamed file actions: per-file names, planned counts, live rows and confirmed totals');
  // The complete terminal detail includes real facts; duplicate delivery still uses stable entry identities.
  await ingest([historical, historicalAnswer, running, ...tools, answer]);
  assert.equal((await nodes()).length, 0, 'successful file tools must not produce a summary until their run ends');
  assert.equal(await page.getByText('已修改 5 个文件', { exact: true }).count(), 0);
  assert.deepEqual(requests, [], 'summary-only historical runs must not automatically fetch tool history');
  await page.evaluate(({ ended, tools, answer }) => window.__changes.sync.ingestRun({ rev: 2, run: ended, items: [...tools, answer] }), { ended, tools, answer });
  const card = page.getByRole('region', { name: '已修改 5 个文件', exact: true });
  await card.waitFor();
  const summaries = await nodes();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].pin, true, 'summary must survive run folding');
  assert.equal(summaries[0].files.length, 5, 'exclude failed tools, non-file tools and tools with no confirmed fact');
  const main = summaries[0].files.find(file => file.path === paths[0]);
  assert.deepEqual({ added: main.added, removed: main.removed, edits: main.edits.length }, { added: 4, removed: 4, edits: 2 }, 'sum actual operations, including reverse edits, rather than computing a net diff');
  assert.deepEqual(summaries[0].files.find(file => file.path === paths[4]).added, null);
  const order = await page.evaluate(() => window.__changes.store.state.nodes.map(node => ({ key: node.key, kind: node.kind })));
  assert.ok(order.findIndex(node => node.kind === 'runFileChanges') > order.findIndex(node => node.key === 'final-answer'), 'summary follows the final answer');
  await ingest([...tools, ended, ...tools]);
  assert.deepEqual(await nodes(), summaries, 'duplicate events must not add files, edits or counts');
  assert.equal(await card.count(), 1);
  await page.getByText('最终回答：修改已经完成。', { exact: true }).waitFor();
  assert.equal(await page.locator('[aria-expanded="false"]').filter({ hasText: '工作耗时' }).count(), 2, 'both ended runs are collapsed');
  assert.equal(await card.getByRole('button', { name: /src\/main\.ts/ }).count(), 1);
  assert.equal(await card.getByRole('button', { name: /package\.json/ }).count(), 0, 'only the first three files are initially shown');
  const assertIconOrder = async path => {
    const row = card.getByRole('button', { name: path, exact: true }).locator('..');
    assert.ok(await row.evaluate(element => element.getBoundingClientRect().height <= 44), `file row must remain compact: ${path}`);
    const geometry = await row.evaluate((element, path) => {
      const basename = path.slice(path.lastIndexOf('/') + 1);
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const textNodes = [];
      while (walker.nextNode()) textNodes.push(walker.currentNode);
      const bounds = text => {
        const textNode = textNodes.find(node => node.textContent.trim() === text);
        if (!textNode) return null;
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const rect = range.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      };
      const rect = element.querySelector('img')?.getBoundingClientRect();
      return { icon: rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, basename: bounds(basename), path: bounds(path) };
    }, path);
    const { icon, basename, path: fullPath } = geometry;
    assert.ok(icon && basename && fullPath, `type icon, basename and full path must be displayed: ${path}`);
    const gap = basename.x - (icon.x + icon.width);
    assert.ok(gap >= -1 && gap <= 8, `icon must sit immediately before the basename: ${path}, gap=${gap}`);
    const columnGap = fullPath.x - (basename.x + basename.width);
    assert.ok(columnGap >= (page.viewportSize().width <= 480 ? 12 : 22), `full path must occupy a separate column with a clear gap: ${path}, gap=${columnGap}`);
    assert.ok(Math.abs(basename.y + basename.height / 2 - fullPath.y - fullPath.height / 2) <= 2, `file name and full path must stay on one line: ${path}`);
    assert.ok(Math.abs(icon.y + icon.height / 2 - basename.y - basename.height / 2) <= 2, `icon and basename must share the same line: ${path}`);
  };
  const assertHeader = async () => {
    const geometry = await card.getByText('已修改 5 个文件', { exact: true }).evaluate(title => {
      const header = title.closest('header');
      const counts = header.querySelector('[title]');
      const icon = header.querySelector('svg, img');
      const rect = element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
      return { title: rect(title), counts: counts && rect(counts), icon: icon && rect(icon), header: rect(header), buttons: header.querySelectorAll('button').length };
    });
    const { title, counts, icon, header } = geometry;
    assert.ok(counts && icon, 'header retains total counts and a small icon');
    assert.equal(geometry.buttons, 0, 'header has no global expand button');
    assert.ok(icon.width > 0 && icon.width <= 20 && icon.height <= 20, 'header icon stays small');
    assert.ok(icon.x + icon.width <= title.x + 1 && title.x + title.width < counts.x, 'header orders small icon, title, then right-aligned totals');
    assert.ok(Math.abs(title.y + title.height / 2 - counts.y - counts.height / 2) <= 2, 'title and totals share one line');
    assert.ok(header.x + header.width - counts.x - counts.width <= 20, 'total counts sit at the right edge');
  };
  await assertHeader();
  for (const path of paths.slice(0, 3)) {
    const row = card.getByRole('button', { name: path, exact: true }).locator('..');
    const icon = row.locator('img');
    const expected = await page.evaluate(path => window.__changes.resolveFileIconUrl(path), path);
    assert.equal(await icon.getAttribute('src'), expected, `file type icon for ${path}`);
    assert.equal(new URL(expected, origin).origin, new URL(origin).origin, 'file icon remains a separately requested image');
    assert.match(new URL(expected, origin).pathname, /^\/assets\/icons\/file-types\/[^/]+\.svg$/, 'file icon uses the unified asset root');
    await icon.evaluate(image => image.decode());
    await assertIconOrder(path);
  }
  // Hover belongs to one file row; the overview header and its neighboring file stay unchanged.
  await page.mouse.move(0, 0);
  const firstRow = card.getByRole('button', { name: paths[0], exact: true }).locator('..');
  const secondRow = card.getByRole('button', { name: paths[1], exact: true }).locator('..');
  const rowColor = row => row.evaluate(element => getComputedStyle(element).backgroundColor);
  const overviewStyle = () => card.getByText('已修改 5 个文件', { exact: true }).evaluate(element => {
    const style = getComputedStyle(element.closest('header'));
    return { background: style.backgroundColor, border: style.borderBottomWidth };
  });
  const [firstBackground, secondBackground, overview] = await Promise.all([rowColor(firstRow), rowColor(secondRow), overviewStyle()]);
  assert.ok(parseFloat(overview.border) > 0, 'overview header must have a visible bottom border');
  await firstRow.hover();
  await page.waitForFunction(({ path, background }) => {
    const toggle = [...document.querySelectorAll('button[aria-label]')].find(element => element.getAttribute('aria-label') === path);
    return toggle && getComputedStyle(toggle.parentElement).backgroundColor !== background;
  }, { path: paths[0], background: firstBackground });
  assert.equal(await rowColor(secondRow), secondBackground, 'hover must not tint the neighboring file');
  assert.deepEqual(await overviewStyle(), overview, 'file hover must not tint the overview header');
  assert.equal(await card.getByRole('button', { name: /Undo|撤销/i }).count(), 0);
  await card.getByRole('button', { name: /src\/main\.ts/ }).click();
  await card.getByText('after-first', { exact: true }).first().waitFor();
  await card.getByText('before-first', { exact: true }).first().waitFor();
  assert.equal(await card.getByText('after-first', { exact: true }).count(), 2, 'per-file expansion directly displays both edits, including the reverse patch');
  assert.equal(await card.getByRole('button').count(), 4, 'opening one file adds no nested diff toggle buttons');
  for (const line of ['before-first', 'after-first', 'second-line', 'third-line']) {
    assert.equal(await card.getByText(line, { exact: true }).count(), 2, `both operations display ${line} without another expansion`);
    for (const preview of await card.getByText(line, { exact: true }).all()) assert.ok(await preview.isVisible());
  }
  assert.doesNotMatch(await card.innerText(), /编辑文件|写入文件|Edit File|Write File/i);
  await card.getByRole('button', { name: '显示另外 2 个文件', exact: true }).click();
  await card.getByRole('button', { name: /package\.json/ }).waitFor();
  await card.getByRole('button', { name: /notes\.txt/ }).waitFor();
  for (const path of paths.slice(1)) await card.getByRole('button', { name: path, exact: true }).click();
  await card.getByText('new-guide', { exact: true }).waitFor();
  await card.getByText('{"fixture":true}', { exact: true }).waitFor();
  await card.getByText('<!-- written-vue -->', { exact: true }).waitFor();
  assert.equal(await card.getByRole('button').count(), 6, 'all diffs expose only five file toggles and the file-list toggle');
  assert.deepEqual(await card.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label') || button.textContent.trim()).sort()),
    [...paths, '收起文件列表'].sort(), 'no global diff toggle, nested tool headers or unnamed diff controls');
  assert.doesNotMatch(await card.innerText(), /编辑文件|写入文件|Edit File|Write File/i);
  for (const path of paths) assert.equal(await card.getByRole('button', { name: path, exact: true }).count(), 1, `one path header per file: ${path}`);
  console.log('PASS ended-run summary: lifecycle, stable-event deduplication, cumulative edit counts, adjacent type icons, file limit and flat all/per-file diffs');
  // Loading historical detail is an explicit user action; pinning then survives another collapse.
  assert.deepEqual(requests, []);
  const timelineBounds = await page.locator('#timeline').boundingBox();
  await page.mouse.move(timelineBounds.x + 2, timelineBounds.y + 20);
  await page.mouse.wheel(0, -3000);
  await page.waitForFunction(() => document.querySelector('#timeline').scrollTop <= 2);
  const historyHead = page.locator('[aria-expanded]').filter({ hasText: '工作耗时' }).first();
  await historyHead.click();
  const historyCard = page.getByRole('region', { name: '已修改 1 个文件', exact: true });
  await historyCard.waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.run_id, 'history');
  assert.ok(await page.locator('#timeline').evaluate(element => element.scrollTop <= 20), 'loading another run after user scroll-up must preserve the reader instead of following the bottom');
  await historyHead.click();
  await historyCard.getByRole('button', { name: /history\/lazy\.ts/ }).waitFor();
  await historyHead.click();
  await historyHead.click();
  assert.equal(requests.length, 1, 'loaded detail is not fetched again when reopening');
  await card.waitFor();
  console.log('PASS lazy history: no automatic detail fetch; manual expansion derives summary, collapse preserves it, reopen reuses loaded facts');
  // Locale and theme are changed on the mounted product components, including the narrow-panel layout.
  await page.evaluate(() => window.__changes.locale('en'));
  const englishCard = page.getByRole('region', { name: 'Edited 5 files', exact: true });
  await englishCard.waitFor();
  assert.doesNotMatch(await englishCard.innerText(), /已修改|查看变更|显示另外/);
  await page.evaluate(() => window.__changes.locale('zh-CN'));
  await card.waitFor();
  const light = await card.evaluate(element => ({ color: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor }));
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForFunction(light => {
    const element = document.querySelector('section[aria-label="已修改 5 个文件"]');
    const style = element && getComputedStyle(element);
    return style && (style.color !== light.color || style.backgroundColor !== light.background);
  }, light);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/run-file-changes-dark.png', fullPage: true });
  await page.setViewportSize({ width: 360, height: 800 });
  await card.scrollIntoViewIfNeeded();
  for (const path of paths.slice(0, 3)) await assertIconOrder(path);
  await assertHeader();
  assert.equal(await card.getByRole('button').count(), 6, 'narrow layout retains the same flat diff interaction');
  await page.screenshot({ path: '/tmp/run-file-changes-mobile.png', fullPage: true });
  const geometry = await card.evaluate(element => ({ width: element.getBoundingClientRect().width, scroll: element.scrollWidth, client: element.clientWidth, page: document.documentElement.scrollWidth, viewport: innerWidth }));
  assert.ok(geometry.width > 0 && geometry.width <= 360, JSON.stringify(geometry));
  assert.ok(geometry.scroll <= geometry.client + 1 && geometry.page <= geometry.viewport + 1, `narrow card must not overflow horizontally: ${JSON.stringify(geometry)}`);
  await card.getByRole('button', { name: /src\/main\.ts/ }).click();
  // A separate run exercises device identities without changing the original five-file fixture.
  await page.evaluate(async () => {
    // Match the timestamped module used by the mounted card so fixture metadata shares its refs.
    const cardSource = await (await fetch('/src/components/chat/RunFileChangesCard.vue')).text();
    const { devicesState } = await import(cardSource.match(/from "([^"]*caches\/devices\.ts[^"]*)"/)[1]);
    devicesState.deviceCatalog.value = [{ device_id: 'catalog-device', name: '本机工作站', type: 'local' }];
    devicesState.managedDevices.value = [{ device_id: 'managed-device', name: '远程构建机', type: 'http', enabled: true }];
  });
  const sharedPath = 'src/shared.ts';
  const deviceSpecs = [
    ['catalog-device', sharedPath, 'catalog-device-line'],
    ['uncatalogued-device', sharedPath, 'raw-device-line'],
    [null, 'legacy/unknown.ts', 'unknown-device-line'],
    ['managed-device', 'server/worker.ts', 'managed-device-line'],
  ];
  const deviceTools = deviceSpecs.map(([deviceId, path, line], index) => {
    const item = tool(`device-edit-${index}`, path, index + 1, 0, `@@ -0,0 +1 @@\n+${line}`, 31 + index);
    return { ...item, run_id: 'devices', payload: { ...item.payload, file_change: { ...item.payload.file_change, ...(deviceId ? { device_id: deviceId } : {}) } } };
  });
  await page.evaluate(({ run, items }) => window.__changes.sync.ingestRun({ rev: 1, run, items }), {
    run: run('devices', 30, true), items: [...deviceTools, entry('device-answer', 'model.call.content', { content: '设备分组验证：不同设备上的同名文件独立展示。' }, 35, 'devices')],
  });
  const deviceCard = page.getByRole('region', { name: '已修改 4 个文件', exact: true });
  await deviceCard.waitFor();
  const deviceSummary = (await nodes()).find(node => node.runKey === 'devices');
  assert.equal(deviceSummary.files.length, 4, 'same path on different devices must not merge');
  assert.deepEqual(deviceSummary.files.map(file => ({ key: file.key, deviceId: file.deviceId, path: file.path, added: file.added })),
    deviceSpecs.map(([deviceId, path], index) => ({ key: JSON.stringify([deviceId, path]), deviceId, path, added: index + 1 })));
  const local = deviceCard.getByRole('region', { name: '设备：本机工作站', exact: true });
  const raw = deviceCard.getByRole('region', { name: '设备：uncatalogued-device', exact: true });
  const unknown = deviceCard.getByRole('region', { name: '设备：设备未知', exact: true });
  await local.waitFor(); await raw.waitFor(); await unknown.waitFor();
  assert.equal(await deviceCard.getByRole('button', { name: 'server/worker.ts', exact: true }).count(), 0, 'three-file limit applies across all device groups');
  assert.equal(await deviceCard.getByRole('button', { name: sharedPath, exact: true }).count(), 2);
  const localRow = local.getByRole('button', { name: sharedPath, exact: true });
  const rawRow = raw.getByRole('button', { name: sharedPath, exact: true });
  const localOpen = local.getByRole('button', { name: `打开文件：${sharedPath}`, exact: true });
  const rawOpen = raw.getByRole('button', { name: `打开文件：${sharedPath}`, exact: true });
  assert.equal(await localOpen.innerText(), 'shared.ts', 'only the basename is the file-open control');
  assert.equal(await unknown.getByRole('button').count(), 1, 'unknown device exposes only the diff toggle');
  assert.equal(await unknown.locator('.base-name').evaluate(element => element.tagName), 'SPAN', 'unknown device has no guessed open target');
  const busEvents = () => page.evaluate(() => window.__changes.events.map(({ event, payload }) => ({ event, payload: payload ?? null })));
  const clickRowArea = async (toggle, selector) => {
    const position = await toggle.evaluate((element, selector) => {
      const row = element.getBoundingClientRect();
      const target = element.parentElement.querySelector(selector).getBoundingClientRect();
      return { x: target.x + target.width / 2 - row.x, y: target.y + target.height / 2 - row.y };
    }, selector);
    await toggle.click({ position });
  };
  const busNames = await page.evaluate(() => window.__changes.SESSION_BUS_EVENTS);
  assert.deepEqual(await busEvents(), [], 'diff toggles and unknown-device files must not dispatch file opens');
  await page.mouse.move(0, 0);
  assert.doesNotMatch(await localOpen.evaluate(element => getComputedStyle(element).textDecorationLine), /underline/, 'basename has no underline at rest');
  await localOpen.hover();
  assert.match(await localOpen.evaluate(element => getComputedStyle(element).textDecorationLine), /underline/, 'hover underlines the basename open action');
  await localOpen.click();
  assert.equal(await localRow.getAttribute('aria-expanded'), 'false', 'filename click must not expand the diff');
  assert.equal(await rawRow.getAttribute('aria-expanded'), 'false');
  await rawOpen.focus();
  await rawOpen.press('Enter');
  assert.equal(await rawRow.getAttribute('aria-expanded'), 'false', 'keyboard file open must not expand the diff');
  const assertOpens = async deviceIds => {
    const events = await busEvents();
    assert.deepEqual(events.filter(item => item.event === busNames.openFile).map(item => item.payload),
      deviceIds.map(deviceId => ({ deviceId, path: sharedPath, isDir: false })), 'each open uses the device and path from its own file fact');
    assert.deepEqual(events.filter(item => item.event === busNames.focusDockFiles),
      deviceIds.map(() => ({ event: busNames.focusDockFiles, payload: null })), 'every file open focuses the right files dock exactly once');
    assert.equal(events.length, deviceIds.length * 2, 'file opens emit only the open and focus events');
  };
  await assertOpens(['catalog-device', 'uncatalogued-device']);
  // The full-path column and the count/arrow side remain diff toggles even for openable files.
  await clickRowArea(localRow, '.detail-path');
  await local.getByText('catalog-device-line', { exact: true }).waitFor();
  await localOpen.click();
  assert.equal(await localRow.getAttribute('aria-expanded'), 'true', 'opening an already expanded filename preserves its diff');
  await assertOpens(['catalog-device', 'uncatalogued-device', 'catalog-device']);
  await clickRowArea(localRow, '.changes-counts');
  assert.equal(await localRow.getAttribute('aria-expanded'), 'false', 'count side collapses the diff');
  await clickRowArea(localRow, '.file-arrow');
  assert.equal(await localRow.getAttribute('aria-expanded'), 'true', 'arrow side expands the diff');
  await clickRowArea(localRow, 'img');
  assert.equal(await localRow.getAttribute('aria-expanded'), 'false', 'type icon collapses the diff');
  const unknownRow = unknown.getByRole('button', { name: 'legacy/unknown.ts', exact: true });
  await clickRowArea(unknownRow, '.base-name');
  assert.equal(await unknownRow.getAttribute('aria-expanded'), 'true', 'unknown-device filename keeps the ordinary row toggle');
  await unknownRow.press('Enter');
  assert.equal(await unknownRow.getAttribute('aria-expanded'), 'false', 'diff toggle remains keyboard accessible');
  await assertOpens(['catalog-device', 'uncatalogued-device', 'catalog-device']);
  await page.evaluate(() => window.__changes.locale('en'));
  await page.getByRole('region', { name: 'Edited 4 files', exact: true }).getByRole('button', { name: `Open file: ${sharedPath}`, exact: true }).first().waitFor();
  await page.evaluate(() => window.__changes.locale('zh-CN'));
  await localOpen.waitFor();
  await localRow.click();
  await local.getByText('catalog-device-line', { exact: true }).waitFor();
  assert.equal(await rawRow.getAttribute('aria-expanded'), 'false', 'same-path file on another device stays collapsed');
  assert.equal(await raw.getByText('raw-device-line', { exact: true }).count(), 0);
  await rawRow.click();
  await raw.getByText('raw-device-line', { exact: true }).waitFor();
  await localRow.click();
  assert.equal(await local.getByText('catalog-device-line', { exact: true }).count(), 0);
  assert.equal(await rawRow.getAttribute('aria-expanded'), 'true', 'collapsing one device must not collapse another');
  await rawRow.click();
  await deviceCard.getByRole('button', { name: '显示另外 1 个文件', exact: true }).click();
  await deviceCard.getByRole('region', { name: '设备：远程构建机', exact: true }).waitFor();
  assert.equal(requests.length, 1, 'device labels and grouping use loaded metadata without fetching devices or file contents');
  await page.setViewportSize({ width: 1100, height: 900 });
  await deviceCard.scrollIntoViewIfNeeded();
  assert.equal(await deviceCard.getByRole('button', { expanded: true }).count(), 1, 'compact screenshot keeps only the file-list toggle open; all file diffs are collapsed');
  await deviceCard.screenshot({ path: '/tmp/run-file-changes-compact.png' });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await deviceCard.screenshot({ path: '/tmp/run-file-changes-light.png' });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await localRow.click();
  await rawRow.click();
  assert.equal(await deviceCard.getByRole('button').count(), 8, 'four diff toggles, three known-device open buttons and the file-list toggle add no nested diff controls');
  assert.deepEqual(await deviceCard.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label') || button.textContent.trim()).sort()),
    [...deviceSpecs.map(([, path]) => path), ...deviceSpecs.filter(([deviceId]) => deviceId).map(([, path]) => `打开文件：${path}`), '收起文件列表'].sort(), 'every known device has one open action alongside its diff toggle');
  await deviceCard.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/run-file-changes-dark.png', fullPage: true });
  await page.setViewportSize({ width: 360, height: 800 });
  await deviceCard.scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/run-file-changes-mobile.png', fullPage: true });
  assert.ok(await deviceCard.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'device groups fit the narrow viewport');
  console.log('PASS device groups: catalog/managed names, ID fallback, unknown identity, global file limit and independent same-path diffs');
  await page.evaluate(files => window.__changes.mountWithoutBus(files), deviceSummary.files.slice(0, 1));
  const withoutBus = page.locator('#without-session-bus');
  assert.equal(await withoutBus.getByRole('button').count(), 1, 'known device without a session bus exposes only the diff toggle');
  assert.equal(await withoutBus.locator('.base-name').evaluate(element => element.tagName), 'SPAN', 'no-session file name has no unavailable open action');
  await clickRowArea(withoutBus.getByRole('button', { name: sharedPath, exact: true }), '.base-name');
  await withoutBus.getByText('catalog-device-line', { exact: true }).waitFor();
  assert.equal(await withoutBus.getByRole('button', { name: sharedPath, exact: true }).getAttribute('aria-expanded'), 'true');
  await assertOpens(['catalog-device', 'uncatalogued-device', 'catalog-device']);
  await page.evaluate(() => window.__changes.disposeWithoutBus());
  console.log('PASS file opening: fact-derived device/path, right-dock focus, isolated click/Enter, hover underline and unknown-device/no-session fallback');
  // All edits of one file share a bounded scroll area, rather than each edit expanding the conversation.
  const longPath = 'src/large-change.ts';
  const longPatch = '@@ -0,0 +1,200 @@\n' + Array.from({ length: 200 }, (_, index) => `+long-line-${index}`).join('\n');
  const longTools = [0, 1].map(index => ({ ...tool(`large-${index}`, longPath, 200, 0, longPatch, 41 + index), run_id: 'large' }));
  await page.evaluate(({ run, items }) => window.__changes.sync.ingestRun({ rev: 1, run, items }), { run: run('large', 40, true), items: longTools });
  const longCard = page.getByRole('region', { name: '已修改 1 个文件', exact: true }).filter({ has: page.getByRole('button', { name: longPath, exact: true }) });
  const longRow = longCard.getByRole('button', { name: longPath, exact: true });
  await longRow.click();
  const scrollArea = longRow.locator('..').locator('..').locator(':scope > .file-diffs');
  for (const viewport of [{ width: 1100, height: 900 }, { width: 360, height: 500 }]) {
    await page.setViewportSize(viewport);
    const size = await scrollArea.evaluate(element => ({ height: element.getBoundingClientRect().height, client: element.clientHeight, scroll: element.scrollHeight, overflow: getComputedStyle(element).overflowY }));
    assert.ok(size.height <= Math.min(360, viewport.height / 2) + 1, JSON.stringify(size));
    assert.ok(size.scroll > size.client, 'long multi-edit diff scrolls inside the file');
    assert.equal(size.overflow, 'auto');
    await scrollArea.evaluate(element => { element.scrollTop = element.scrollHeight; });
    assert.ok(await scrollArea.evaluate(element => element.scrollTop > 0), 'remaining diff is reachable by internal scrolling');
  }
  await longRow.click();
  assert.equal(await scrollArea.count(), 0, 'file collapses normally after scrolling its diff');
  console.log('PASS long diffs: shared per-file maximum height, responsive viewport cap and internal scrolling');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  await page.evaluate(() => window.__changes.dispose());
  console.log('PASS mounted Chinese/English copy, dark theme and 360px layout');
} finally {
  await browser.close();
}
