// Real product cards and skeleton slots; only timeline facts are isolated fixtures.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
  const errors = [], unexpected = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    // The real Dispatch card reads the definition catalog; this timeline has no custom definitions.
    if (request.method() === 'GET' && url.pathname === '/api/subagents') return route.fulfill({ json: { items: [] } });
    unexpected.push(`${request.method()} ${url.pathname}`);
    return route.fulfill({ status: 501, json: { code: 'UNEXPECTED_FIXTURE_API' } });
  });
  await page.route(`${origin}/mixed-spacing-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="app"></div><div class="skeleton-timeline" style="height:900px;width:900px;overflow:auto"><div id="rows"></div></div></body></html>' }));
  await page.goto(`${origin}/mixed-spacing-contract`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css'); await import('/src/styles/theme/light.css');
    await import('/src/components/chat/ChatSkeletonTimeline.vue');
    const source = await (await fetch('/src/main.ts')).text();
    const { createApp, h } = await import(source.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const { createPinia } = await import(source.match(/from "([^"]*deps\/pinia.js[^"]*)"/)[1]);
    const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
    const { setAppContext, setRenderPinia, renderVueComponent } = await import(rendererSource.match(/from "([^"]*vueRender.ts[^"]*)"/)[1]);
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const { explorationCounts } = await import('/src/view/panelViews.ts');
    const { default: ExplorationGroup } = await import('/src/components/chat/ExplorationGroup.vue');
    const { RenderList } = await import('/tests/fixtures/browserSkeleton.ts');
    const app = createApp({ render: () => null }); const pinia = createPinia(); app.use(pinia);
    app.use((await import('/src/i18n/index.ts')).i18n);
    app.config.globalProperties.$t = (await import('/src/composables/useLocale.ts')).t;
    app.directive('scan', (await import('/src/directives/scan.ts')).vScan);
    app.mount('#app'); setAppContext(app._context); setRenderPinia(pinia);
    const tool = (key, name, args = {}) => ({ key, kind: 'toolCall', rev: 1, name, callId: key, arguments: args, status: 'completed', result: 'done', terminal: true });
    const answer = (key, text) => ({ key, kind: 'answer', rev: 1, text });
    const nodes = [
      tool('plain', 'CustomTool'),
      answer('paragraph', '普通回答第一段。\n\n普通回答第二段。'),
      tool('processes', 'ShellTaskList', {}),
      answer('heading', '# 标题开头\n\n标题后的正文。'),
      tool('dispatch', 'DispatchSubagent', { name: '检查代理', task: '检查卡片间距', task_title: '间距检查' }),
      { key: 'notice', kind: 'notice', rev: 1, noticeKind: 'system', title: '系统提醒', detail: '这是一条提醒。' },
      tool('wait', 'WaitMailbox', { wait_for: '等待检查完成' }),
      answer('code', '```ts\nconst answer = 42;\n```'),
      { key: 'thinking', kind: 'thinking', rev: 1, text: '检查组件外部间距', streaming: false },
      { key: 'compaction', kind: 'notice', rev: 1, noticeKind: 'compaction', outcome: 'completed', summary: '上下文摘要' },
      answer('list', '- 列表第一项\n- 列表第二项'),
    ];
    const fold = key => ({ kind: 'fold', key, items: [tool(`${key}-one`, 'Read', { path: '/tmp/one' }), tool(`${key}-two`, 'Bash', { command: 'pwd' })] });
    const rows = nodes.map(item => ({ kind: 'single', key: item.key, item }));
    rows.splice(1, 0, fold('work-a'), fold('work-b'));
    const host = {
      renderItem: (item, target) => renderContentItem(item, target, { sessionId: 'spacing-fixture' }),
      renderFoldHead(ctx, target) {
        const own = document.createElement('span'); own.dataset.foldOwnToggle = 'true'; own.style.display = 'contents'; target.replaceChildren(own);
        return renderVueComponent(ExplorationGroup, { collapsible: true, counts: explorationCounts(ctx.items), expanded: ctx.expanded, active: false, trailing: false, onToggle: ctx.onToggle }, own);
      },
      foldDurationMs: 0,
    };
    const list = new RenderList(document.querySelector('#rows'), { host }); list.update(rows);
    const runRoot = document.createElement('div'); runRoot.id = 'real-run-root'; document.querySelector('#rows').append(runRoot);
    const runList = new RenderList(runRoot, { host, displayMemory: new Map([['ordinary', true], ['pinned', true]]) });
    runList.update(['ordinary', 'pinned'].map(id => ({
      kind: 'runBlock', key: id,
      run: { key: `run-${id}`, runId: id, rev: 1, terminal: true },
      rows: [
        { kind: 'fold', key: `work-${id}`, items: [tool(`read-${id}`, 'Read', { path: '/tmp/a' }), tool(`bash-${id}`, 'Bash', { command: 'pwd' })] },
        { kind: 'single', key: `answer-${id}`, item: { ...answer(`answer-${id}`, 'short answer'), pin: id === 'pinned' } },
      ],
    })));
    window.__spacing = { list, runList, app };
    window.__spacingMeasure = () => {
      const visible = [];
      for (const row of document.querySelector('#rows').children) {
        if (row.id === 'real-run-root') continue;
        const fold = row.querySelector('[data-hv="fold"]');
        if (fold) {
          visible.push({ key: row.dataset.hvKey, el: fold.querySelector('.exploration-header'), foldHead: true });
          if (fold.dataset.hvExpanded === 'true') for (const entry of fold.querySelector('[data-hv="fold-inner"]').children) visible.push({ key: entry.dataset.hvKey, el: entry.querySelector(':scope > :not([data-hv="pin"])') });
        } else {
          const entry = row.querySelector('[data-hv="entry"]');
          const content = [...entry.children].filter(child => child.dataset.hv !== 'pin').flatMap(child => {
            if (!child.classList.contains('markdown-body')) return [child];
            const renderer = child.querySelector('.md-renderer');
            return [...renderer.children].filter(part => !part.classList.contains('md-pending-host')).flatMap(part => part.children.length ? [...part.children] : part.textContent.trim() ? [part] : []);
          });
          const bounds = content.map(child => child.getBoundingClientRect());
          visible.push({ key: row.dataset.hvKey, el: { getBoundingClientRect: () => ({ top: Math.min(...bounds.map(r => r.top)), bottom: Math.max(...bounds.map(r => r.bottom)) }) } });
        }
      }
      return visible.map(({key, el, foldHead}, index) => ({key, foldHead: Boolean(foldHead), top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, gap: index ? el.getBoundingClientRect().top - visible[index-1].el.getBoundingClientRect().bottom : null}));
    };
  });
  await page.waitForFunction(() => document.querySelectorAll('.markdown-body p').length >= 3);
  await page.locator('[data-hv-key="processes"] .tool-row-name').waitFor();
  await page.locator('[data-hv-key="dispatch"] button.tool-row.is-dispatch .dispatch-row-task').waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('#real-run-root .markdown-body')].every(el => el.textContent.includes('short answer')));
  const realRunSpacing = await page.evaluate(() => [...document.querySelectorAll('#real-run-root [data-hv="run-block"]')].map(run => {
    const renderer = run.querySelector('.md-renderer');
    const parts = [...renderer.children].filter(el => !el.classList.contains('md-pending-host') && el.textContent.trim());
    const first = parts[0].firstElementChild ?? parts[0];
    return { run: run.dataset.hvRun, gap: first.getBoundingClientRect().top - run.querySelector('.exploration-header').getBoundingClientRect().bottom, margin: getComputedStyle(first).marginTop };
  }));
  // Expected 20px here, not the timeline's 18px rhythm. The reading starts from the INNER `.exploration-header` (the
  // ExplorationGroup's own button, `padding: var(--space-0-5) 0`, i.e. 2px) while the 9px halves belong to the OUTER
  // skeleton `[data-hv="fold-head"]` button that wraps it. The inner button sits 2px above the outer box's bottom edge,
  // so a distance measured FROM it is 2px longer than the user-facing one: inner-header bottom → next answer = 2 + 9 + 9.
  // The real rhythm (outer fold head → next entry) is unchanged at 18px. The styles are byte-identical to the pre-fix
  // baseline; this assertion moved from 18 to 20 only to match what this element choice reads.
  for (const row of realRunSpacing) {
    assert.ok(Math.abs(row.gap - 20) <= 1, `real run ${row.run}: fold to short answer gap=${row.gap}, expected 20px`);
    assert.equal(row.margin, '0px');
  }
  console.log('real run short-answer spacing:', JSON.stringify(realRunSpacing));
  // Each adjacency is read from the previous row's element: an ordinary entry is measured by its content box (9px
  // padding lives outside it → 18px to the next row), but a fold head is measured by its inner `.exploration-header`,
  // which ends 2px above the outer fold-head box → 20px. So the expected gap depends on what the PREVIOUS row is.
  const expectedGap = (row, index, rows) => index > 0 && rows[index - 1].foldHead ? 20 : 18;
  const measure = async label => {
    const rows = await page.evaluate(() => window.__spacingMeasure());
    console.log(`${label}: ${rows.length} cards/summaries, gaps=${[...new Set(rows.slice(1).map(row => row.gap))].join(',')}px`);
    for (const [index, row] of rows.entries()) {
      if (!index) continue;
      const expected = expectedGap(row, index, rows);
      assert.ok(Math.abs(row.gap - expected) <= 1, `${label}: ${row.key} gap=${row.gap}, expected ${expected}px`);
    }
  };
  await measure('collapsed');
  await page.locator('[data-hv-key="work-a"] .exploration-header').click();
  await page.waitForFunction(() => document.querySelector('[data-hv-key="work-a"] [data-hv="fold"]').dataset.hvPhase === 'open');
  await measure('expanded');
  await page.locator('[data-hv-key="work-a"] .exploration-header').click();
  await page.waitForFunction(() => document.querySelector('[data-hv-key="work-a"] [data-hv="fold"]').dataset.hvPhase === 'closed');
  await measure('closed again');
  const markdown = await page.evaluate(() => {
    const body = document.querySelector('[data-hv-key="paragraph"] .markdown-body');
    const blocks = [...body.querySelectorAll('.md-renderer > div:first-child > *, .md-renderer > p > *')];
    return { first: getComputedStyle(blocks[0]).marginTop, last: getComputedStyle(blocks.at(-1)).marginBottom, internal: getComputedStyle(blocks[0]).marginBottom };
  });
  assert.equal(markdown.first, '0px'); assert.equal(markdown.last, '0px'); assert.ok(parseFloat(markdown.internal) > 0, 'paragraph interior spacing must remain');
  // The renderer also emits raw text in its tentative paragraph while a chunk is incomplete.
  // Exercise that public rendering shape in the same mounted answer host, without changing card interiors.
  const tentative = await page.evaluate(() => {
    const renderer = document.querySelector('[data-hv-key="paragraph"] .md-renderer');
    const complete = renderer.firstElementChild;
    const paragraph = renderer.querySelector(':scope > p');
    complete.replaceChildren(); paragraph.textContent = '尚未闭合的流式文本';
    const isolated = { top: getComputedStyle(paragraph).marginTop, bottom: getComputedStyle(paragraph).marginBottom };
    complete.innerHTML = '<p>已经完成的第一段。</p><p>已经完成的第二段。</p>';
    return { isolated, internal: getComputedStyle(complete.lastElementChild).marginBottom, bottom: getComputedStyle(paragraph).marginBottom };
  });
  assert.deepEqual(tentative.isolated, { top: '0px', bottom: '0px' });
  assert.ok(parseFloat(tentative.internal) > 0, 'completed paragraphs before tentative text retain their interior spacing');
  assert.equal(tentative.bottom, '0px');
  assert.deepEqual(unexpected, [], 'all API requests must match the local fixture contract');
  assert.deepEqual(errors, []);
  await page.evaluate(() => { window.__spacing.list.dispose(); window.__spacing.runList.dispose(); window.__spacing.app.unmount(); });
  console.log('PASS mixed timeline: 18px card/process-summary gaps (20px when read from a fold head inner header), expanded groups, no closed-body gap, preserved Markdown interior spacing');
} finally { await browser.close(); }
