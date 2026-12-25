// Real pending panels, API adapter and ChatView scoped CSS; all API traffic is fixture-owned.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { installObservationFixture, observationOpening, waitForObservationSubscription } from './fixtures/sessionObservation.mjs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
// The wire block carries the question payload object declared by the product tool.
const payload = { title: '随便聊聊', questions: [
  { id: 'environment', title: '想聊的环境', type: 'single_select', options: ['staging', 'prod'] },
  { id: 'checks', title: '想聊的话题', type: 'multi_select', options: ['备份', '监控'] },
  ...Array.from({ length: 10 }, (_, i) => ({ id: `notes-${i}`, title: `长问题 ${i + 1}：${'请补充你对这个话题的想法和下一步安排。'.repeat(60)}`, type: 'text' })),
] };
const question = {
  block_id: 'pending-question', kind: 'wait', call_id: 'question-call', run_id: 'run-fixture', agent_id: 'child-1', deadline: null,
  block: { kind: 'question', payload },
};
const { block: questionBlock, ...blockIdentity } = question;
const approval = {
  ...blockIdentity, block_id: 'pending-approval', kind: 'approval', call_id: 'approval-call', reason: {},
  request: {
    tool: { name: 'Write', title: 'Write', arguments: { path: '/fixture/plan.md' } },
    question: { kind: 'write', params: { object: '/fixture/plan.md' } }, basis: { code: 'needs_confirmation', params: {} },
    question_text: '', why_text: '', escalated: false,
  },
};
const errors = [], unexpected = [], confirmations = [];
let rejectNextQuestion = true;
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => console.error('fixture request failed:', request.url(), request.failure()?.errorText));
  page.on('response', response => { if (response.status() >= 500 && !response.url().includes('/api/')) console.error('fixture module error:', response.status(), response.url()); });
  await page.route(`${origin}/pending-requests-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body style="margin:0"><div id="root"></div></body></html>' }));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/api/sessions/confirm' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON(); confirmations.push(body);
      if (body.response.kind === 'tool_result' && rejectNextQuestion) {
        rejectNextQuestion = false;
        return json({ error: '暂时无法提交，请重试', code: 'INTERNAL_ERROR', retryable: true }, 503);
      }
      // An HTTP acknowledgement never edits the authoritative pending fixture.
      return json({ status: 'recorded', block_id: body.block_id });
    }
    unexpected.push({ path, method: route.request().method() });
    return json({ error: 'unexpected fixture request' }, 501);
  });
  await installObservationFixture(page, [observationOpening('pending-fixture', 'main', { pending: [question] })]);
  await page.goto(`${origin}/pending-requests-contract`);
  await page.evaluate(async () => {
    await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'), import('/node_modules/element-plus/dist/index.css')]);
    const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
    const { createPinia } = await import('/node_modules/.vite/deps/pinia.js');
    const { default: PendingRequestsPanel } = await import('/src/components/chat/PendingRequestsPanel.vue');
    const { default: SubagentEntryChip } = await import('/src/components/chat/SubagentEntryChip.vue');
    const { default: TaskStepList } = await import('/src/components/chat/TaskStepList.vue');
    const { default: ActiveProcessList } = await import('/src/components/chat/ActiveProcessList.vue');
    const { default: ChatView } = await import('/src/views/ChatView.vue');
    const { sessions } = await import('/src/api/index.ts');
    const { useSessionSync } = await import('/src/composables/useSessionSync.ts');
    assertScope(ChatView.__scopeId);
    function assertScope(value) { if (!value) throw new Error('ChatView scoped style identity is missing'); }
    const scoped = { [ChatView.__scopeId]: '' };
    const minimized = ref(false), anchor = ref(null), boundary = ref(null), inputHeight = ref(90), statusHeight = ref(52), anchorEnabled = ref(true);
    const answerCalls = [], subagentOpenCalls = [], processOpenCalls = [];
    const openPanel = ref(null), floatingEnabled = ref(false), floatingOpen = ref([false, false]);
    // ActiveSubagentItem from src/api/index.ts: snake_case identity and nullable execution times.
    const subagents = ref([{ dispatch_id: 'fixture-dispatch', child_agent_id: 'child-1', tool_call_id: 'fixture-dispatch-call',
      task: '子 Agent 摘要不得出现在入口', mode: 'async', state: 'running', first_round_state: null,
      agent_kind: 'custom', agent_label: '测试子 Agent', agent_name: 'fixture-agent', created_at: null, started_at: null,
      first_round_started_at: null, first_round_finished_at: null, awaits_product: false, todos: [] }]);
    const tasks = ref([{ id: 'fixture-task', subject: '测试任务', state: 'in_progress' }]);
    const processes = ref([{ process_id: 'fixture-process', agent_id: 'main', device_id: 'fixture-device', description: '测试进程', started_at: null }]);
    async function confirm(blockId, kind, content, outcome, agentId) {
      answerCalls.push({ blockId, kind, outcome, agentId });
      const response = kind === 'approval' ? { kind, decision: outcome }
        : outcome === 'resolved' ? { kind: 'tool_result', outcome, content } : { kind: 'tool_result', outcome };
      await sessions.confirm({ session_id: 'pending-fixture', block_id: blockId, response });
    }
    const app = createApp({ setup() {
      const sync = useSessionSync();
      void sync.open('pending-fixture', 'main');
      return () => h('main', { style: 'width:min(900px,100vw);height:calc(100dvh - 32px);margin:16px auto' }, [
      h('section', { ...scoped, class: 'chat-pane', 'aria-label': '测试会话' }, [
        h('header', { ...scoped, 'data-testid': 'status', style: `height:${statusHeight.value}px;flex:none` }, '会话标题栏'),
        h('div', { ...scoped, class: 'chat-view', ref: boundary, 'data-testid': 'boundary' }, [
          h('div', { ...scoped, 'data-testid': 'timeline', style: 'flex:1 1 auto;min-height:0;overflow:auto' }, '真实布局中的消息区域'),
          h('div', { ...scoped, class: 'input-area', ref: anchor, 'data-testid': 'input-area' }, [
            h('div', { ...scoped, class: 'message-composer' }, [
              h('div', { ...scoped, class: 'composer-panels', 'data-testid': 'chips' }, [
                h(PendingRequestsPanel, { pending: sync.pending.value, minimized: minimized.value, 'onUpdate:minimized': value => { minimized.value = value; }, anchorEl: anchorEnabled.value ? anchor.value : null, boundaryEl: boundary.value, selfAgentId: 'main',
                  onAnswerQuestion: (id, content, outcome, agentId) => confirm(id, 'wait', content, outcome, agentId),
                  onAnswerApproval: (id, approved, agentId) => confirm(id, 'approval', '', approved ? 'approved' : 'rejected', agentId) }),
                h(SubagentEntryChip, { 'data-testid': 'subagent-chip', subagents: subagents.value, onOpen: () => { subagentOpenCalls.push('open'); } }),
                h(TaskStepList, { 'data-testid': 'task-chip', tasks: tasks.value, open: openPanel.value === 'task', 'onUpdate:open': value => { openPanel.value = value ? 'task' : null; } }),
                h(ActiveProcessList, { 'data-testid': 'process-chip', processes: processes.value, onOpen: () => { openPanel.value = null; processOpenCalls.push('open'); } }),
              ]),
              // Match the real composer's centered content column, rather than a full-width native textarea.
              h('textarea', { 'aria-label': '聊天输入', style: `display:block;box-sizing:border-box;width:100%;max-width:var(--composer-max);margin:0 auto;height:${inputHeight.value}px` }),
            ]),
          ]),
        ]),
      ]),
      // Isolated detail-panel anchors exercise floating placement without changing the main row.
      ...(floatingEnabled.value ? ['left:180px;top:480px', 'right:20px;top:32px'].map((position, i) =>
        h('aside', { 'aria-label': `浮动待办夹具 ${i}`, style: `position:fixed;${position}` }, [
          h(TaskStepList, { tasks: [{ id: `floating-${i}`, subject: `浮动任务 ${i}`, state: 'pending' }], floating: true,
            open: floatingOpen.value[i], 'onUpdate:open': value => { floatingOpen.value[i] = value; } }),
        ])) : []),
    ]);
    } });
    app.use(createPinia()).use((await import('/src/i18n/index.ts')).i18n);
    app.config.globalProperties.$t = (await import('/src/composables/useLocale.ts')).t;
    app.mount('#root');
    window.__pending = { minimized, inputHeight, statusHeight, anchorEnabled, answerCalls, subagents, tasks, processes, openPanel, floatingEnabled, floatingOpen, subagentOpenCalls, processOpenCalls, app };
  });
  await waitForObservationSubscription(page, 'pending-fixture');

  const card = page.getByRole('region', { name: '待处理请求', exact: true });
  const panel = page.getByRole('region', { name: '需要你的回答', exact: true });
  const heading = panel.getByRole('heading', { name: '随便聊聊', exact: true });
  const submit = panel.getByRole('button', { name: '提交回答', exact: true });
  const skip = panel.getByRole('button', { name: '跳过回答', exact: true });
  const expand = page.getByRole('button', { name: '展开待处理请求', exact: true });
  const frames = () => page.evaluate(() => new Promise(resolve => { let n = 12; const tick = () => --n ? requestAnimationFrame(tick) : resolve(); requestAnimationFrame(tick); }));
  const publish = async items => { await page.evaluate(items => { window.__observationFixture.pending('pending-fixture', items); }, items); await frames(); };
  async function navigateTo(index, group = panel) {
    const navigation = group.getByRole('navigation');
    for (;;) {
      const current = Number((await navigation.innerText()).match(/(\d+)\s*\/\s*\d+/)[1]) - 1;
      if (current === index) return;
      await navigation.getByRole('button').nth(current < index ? 1 : 0).click();
    }
  }
  const entryTriggers = () => [expand, ...['subagent-chip', 'task-chip', 'process-chip'].map(id => page.getByTestId(id).getByRole('button').first())];
  async function entryRow(counts, { wrapped = false } = {}) {
    await frames();
    const editor = await box(page.getByRole('textbox', { name: '聊天输入', exact: true }));
    const entries = entryTriggers(), bounds = await Promise.all(entries.map(box));
    assert.ok(Math.abs(bounds[0].x - editor.x) <= 1, 'entries start at the editor content column');
    const rowStyle = await page.getByTestId('chips').evaluate(el => {
      const s = getComputedStyle(el); return { justify: s.justifyContent, align: s.alignItems, wrap: s.flexWrap };
    });
    assert.ok(['flex-start', 'start', 'flow-start'].includes(rowStyle.justify), 'real ChatView CSS left-aligns the entry row');
    assert.equal(rowStyle.align, 'center', 'real ChatView CSS vertically centers entries');
    assert.equal(rowStyle.wrap, 'wrap', 'real ChatView CSS allows entry wrapping');
    for (let i = 0; i < entries.length; i++) {
      const trigger = entries[i], rect = bounds[i];
      assert.equal((await trigger.innerText()).replace(/\s/g, ''), String(counts[i]), 'entry displays its count (tasks use processed/total), without labels or summaries');
      const name = await trigger.evaluate(el => el.getAttribute('aria-label')?.trim());
      assert.ok(name && /[^\d\s()（）]/u.test(name), `entry ${i} has a descriptive accessible name`);
      assert.equal(await trigger.locator('svg').count(), 1, 'one entry icon, without an extra arrow');
      const icon = await box(trigger.locator('svg'));
      assert.equal(rect.height, 32, 'entry has a 32px hit target');
      assert.equal(icon.width, 18, 'entry icon retains its 18px width');
      assert.equal(icon.height, 18, 'entry icon retains its 18px height');
      assert.ok(rect.x >= editor.x - 1 && rect.x + rect.width <= editor.x + editor.width + 1, 'entry fits the input column');
      assert.ok(rect.y + rect.height <= editor.y + 1, 'entry stays above the editor');
      if (i) {
        const previous = bounds[i - 1];
        if (Math.abs(rect.y - previous.y) < 1) assert.ok(rect.x >= previous.x + previous.width, 'pending/subagent/task/process progress from left to right');
        else {
          // A wrapped entry must sit below the previous row and restart at the editor's content edge.
          // Whether a given narrow viewport wraps at all is a font-metric outcome (four entries need ~242px;
          // the 320px column is 240px), so only an explicit `wrapped` expectation requires a wrap to happen.
          assert.ok(rect.y >= previous.y + previous.height, 'wrapped entries keep source order top to bottom');
          assert.ok(Math.abs(rect.x - editor.x) <= 1, 'wrapped row starts at the same left content edge');
        }
      }
    }
    if (wrapped) assert.ok(bounds.some(rect => rect.y > bounds[0].y + 1), 'constrained row actually wraps rather than compressing icons');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'entry row causes no horizontal page overflow');
    return bounds;
  }
  const box = async locator => { const value = await locator.boundingBox(); assert.ok(value, 'visible element has layout bounds'); return value; };
  async function geometry() {
    await frames();
    const [floating, input, boundary, status] = await Promise.all([box(card), box(page.getByTestId('input-area')), box(page.getByTestId('boundary')), box(page.getByTestId('status'))]);
    assert.ok(floating.height > 0 && floating.width > 0);
    assert.ok(floating.y >= boundary.y - 1 && floating.y >= status.y + status.height - 1, `card stays below the title bar: ${JSON.stringify({ floating, boundary, status })}`);
    assert.ok(floating.y + floating.height <= input.y + 1, `card ends above input-area: ${JSON.stringify({ floating, input })}`);
    assert.ok(floating.x >= boundary.x - 1 && floating.x + floating.width <= boundary.x + boundary.width + 1, 'card stays inside chat-view horizontally');
    assert.equal(await card.evaluate(el => getComputedStyle(el).position), 'fixed');
    assert.equal(await card.evaluate(el => el.parentElement === document.body), true, 'expanded card is teleported outside composer overflow');
    const minimize = card.getByRole('button', { name: '最小化', exact: true });
    assert.equal(await minimize.count(), 1, 'mixed and multi-question batches share one host minimize action');
    const minimizeLayout = await minimize.evaluate(el => {
      const header = el.closest('header'), firstHeader = el.closest('[aria-label="待处理请求"]').querySelector('header');
      const rect = el.getBoundingClientRect(), headerRect = header?.getBoundingClientRect();
      return { firstHeader: header === firstHeader, position: getComputedStyle(el).position,
        inHeader: !!headerRect && rect.left >= headerRect.left && rect.right <= headerRect.right && rect.top >= headerRect.top && rect.bottom <= headerRect.bottom };
    });
    assert.equal(minimizeLayout.firstHeader, true, 'minimize belongs to the actual first panel header');
    assert.equal(minimizeLayout.position, 'static', 'minimize stays in normal header flex flow');
    assert.equal(minimizeLayout.inHeader, true, 'the title row contains the whole minimize hit target');
  }
  async function findFieldsScroll(questionGroup = panel) {
    // Discover the actual scrolling region around the first field without binding to a CSS class.
    return questionGroup.getByRole('group').first().evaluateHandle(field => {
      for (let el = field.parentElement; el && el !== document.body; el = el.parentElement) {
        if (/auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 5) return el;
      }
      throw new Error('Long questions need a scrollable fields region');
    });
  }
  async function roundedCorners(screenshotPath) {
    const corners = await card.evaluate(el => {
      const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
      const definitions = [
        ['top-left', rect.left, rect.top, 1, 1, style.borderTopLeftRadius],
        ['top-right', rect.right, rect.top, -1, 1, style.borderTopRightRadius],
        ['bottom-left', rect.left, rect.bottom, 1, -1, style.borderBottomLeftRadius],
        ['bottom-right', rect.right, rect.bottom, -1, -1, style.borderBottomRightRadius],
      ];
      return definitions.map(([name, x, y, dx, dy, rawRadius]) => {
        const radius = parseFloat(rawRadius);
        const hits = inset => el.contains(document.elementFromPoint(x + dx * inset, y + dy * inset));
        return { name, radius, outside: hits(0.5), inside: hits(Math.max(3, radius * 0.8)) };
      });
    });
    for (const corner of corners) {
      assert.ok(corner.radius >= 4, `${corner.name} keeps a visible radius`);
      assert.equal(corner.outside, false, `${corner.name} clips square child backgrounds at the outer corner`);
      assert.equal(corner.inside, true, `${corner.name} retains the card inside its rounded edge`);
    }
    await page.screenshot({ path: screenshotPath });
  }
  async function hitVisible(locator, label) {
    await locator.scrollIntoViewIfNeeded(); await frames();
    const result = await locator.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      return { hit: el.contains(document.elementFromPoint(x, y)), x, y, width: rect.width, height: rect.height };
    });
    assert.ok(result.hit && result.width > 0 && result.height > 0, `${label} is visible and receives pointer hits after scrolling: ${JSON.stringify(result)}`);
  }
  await heading.waitFor(); await geometry();
  assert.equal(await card.getByRole('button', { name: '最小化', exact: true }).count(), 1, 'the pending host owns the only minimize action');
  assert.equal(await panel.getByRole('button', { name: /^(收起|展开)$/ }).count(), 0, 'question groups do not duplicate the host collapse control');
  await roundedCorners('/tmp/pendingRequestsPanel-normal.png');
  assert.equal(await card.getByRole('heading').count(), 1, 'only the question tool title is rendered');
  assert.equal(await card.getByText('待处理', { exact: true }).count(), 0, 'no duplicate pending heading');
  await panel.getByText(/已回答\s*0\s*\/\s*12/).waitFor();
  assert.equal(await panel.getByRole('button', { name: payload.questions[1].title, exact: true }).last().isDisabled(), true, 'unanswered current question cannot advance through the answer action');
  await navigateTo(payload.questions.length - 1);
  assert.equal(await submit.isDisabled(), true);
  const initialInput = await box(page.getByRole('textbox', { name: '聊天输入', exact: true }));
  const scroll = await findFieldsScroll();
  assert.equal(await heading.evaluate((el, scroller) => scroller.contains(el), scroll), false, 'title is outside the scrolling fields');
  assert.equal(await submit.evaluate((el, scroller) => scroller.contains(el), scroll), false, 'footer is outside the scrolling fields');
  const before = { heading: await box(heading), submit: await box(submit), skip: await box(skip) };
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; }); await frames();
  assert.ok(await scroll.evaluate(el => el.scrollTop > 100), 'long question fields actually scroll');
  for (const [name, locator] of [['heading', heading], ['submit', submit], ['skip', skip]]) {
    const after = await box(locator);
    assert.ok(Math.abs(after.y - before[name].y) < 2, `${name} remains fixed while fields scroll`);
  }
  await panel.getByRole('textbox', { name: '你的回答', exact: true }).last().fill('末题草稿');
  await panel.getByText(/已回答\s*1\s*\/\s*12/).waitFor();
  await card.getByRole('button', { name: '最小化', exact: true }).click();
  await expand.waitFor(); assert.equal(await card.isVisible(), false);
  assert.equal((await expand.innerText()).trim(), '1', 'one pending item still shows its total');
  await entryRow([1, 1, '1/1', 1]);
  const minimizedInput = await box(page.getByRole('textbox', { name: '聊天输入', exact: true }));
  assert.ok(Math.abs(minimizedInput.width - initialInput.width) < 2, 'minimizing does not shrink input width');
  await entryTriggers()[1].click();
  assert.deepEqual(await page.evaluate(() => window.__pending.subagentOpenCalls), ['open'], 'subagent entry invokes onOpen');
  await entryTriggers()[2].click();
  const taskDetails = page.getByRole('dialog').filter({ hasText: '测试任务' });
  async function mainTaskAlignment() {
    await frames();
    const [popover, group, trigger] = await Promise.all([box(taskDetails), box(page.getByTestId('chips')), box(entryTriggers()[2])]);
    assert.ok(trigger.x > group.x + 10, 'task entry follows other icons, so group and task anchor are distinct');
    assert.ok(Math.abs(popover.x - group.x) <= 1, 'main task popover starts at the whole icon group left edge');
    assert.ok(popover.x >= 0 && popover.x + popover.width <= page.viewportSize().width, 'main task popover fits the viewport');
  }
  await taskDetails.waitFor();
  await mainTaskAlignment();
  assert.equal(await entryTriggers()[2].getAttribute('aria-expanded'), 'true');
  await page.evaluate(() => {
    window.__pending.tasks.value = ['in_progress', 'completed', 'cancelled', 'failed', 'abandoned', 'pending'].map((state, i) => ({
      id: `mixed-task-${i}`, subject: `测试任务 ${state}`, description: `保留的任务详情 ${state}`, state,
    }));
  });
  await entryRow([1, 1, '5/6', 1]);
  assert.match(await entryTriggers()[2].getAttribute('aria-label'), /5\/6/);
  assert.match(await entryTriggers()[2].getAttribute('title'), /5\/6/);
  assert.equal(await taskDetails.locator('.task-step-item').count(), 6, 'all task states retain their detail rows');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await frames();
    const progress = await entryTriggers()[2].evaluate(el => {
      const colors = ['.task-progress-done', '.task-progress-divider', '.task-progress-total'].map(selector => getComputedStyle(el.querySelector(selector)).color);
      const probe = document.createElement('span'); el.append(probe);
      const tokens = ['--color-primary', '--color-text-tertiary', '--color-text-secondary'].map(token => {
        probe.style.color = `var(${token})`; return getComputedStyle(probe).color;
      });
      probe.remove(); return { colors, tokens };
    });
    assert.notEqual(progress.colors[0], progress.colors[2], `${theme}: processed count is distinct from total`);
    assert.deepEqual(progress.colors, progress.tokens, `${theme}: processed/slash/total use primary/tertiary/secondary colors`);
    assert.equal((await entryTriggers()[2].innerText()).replace(/\s/g, ''), '5/6');
    assert.match(await entryTriggers()[2].getAttribute('aria-label'), /5\/6/);
    assert.match(await entryTriggers()[2].getAttribute('title'), /5\/6/);
    await entryTriggers()[2].focus(); await page.keyboard.press('Enter');
    await taskDetails.waitFor({ state: 'hidden' });
    await entryTriggers()[2].focus(); await page.keyboard.press('Enter');
    await taskDetails.waitFor();
    assert.equal(await entryTriggers()[2].getAttribute('aria-expanded'), 'true', `${theme}: task details still open with keyboard`);
    assert.equal(await taskDetails.locator('.task-step-item').count(), 6, `${theme}: all details survive theme and selection changes`);
    await mainTaskAlignment();
    await page.setViewportSize({ width: 320, height: 850 });
    await mainTaskAlignment();
    await page.setViewportSize({ width: 1100, height: 850 });
    await mainTaskAlignment();
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  for (const state of ['in_progress', 'completed', 'cancelled', 'failed', 'abandoned', 'pending']) {
    assert.equal(await taskDetails.locator(`.task-step-item.state-${state}`).count(), 1);
    assert.equal(await taskDetails.getByText(`保留的任务详情 ${state}`, { exact: true }).count(), 1);
  }
  await page.evaluate(() => { window.__pending.tasks.value = window.__pending.tasks.value.map(task => ({ ...task, state: 'pending' })); });
  await entryRow([1, 1, '0/6', 1]);
  assert.equal(await taskDetails.locator('.task-step-item.state-pending').count(), 6);
  await page.evaluate(() => { window.__pending.tasks.value[0].state = 'completed'; });
  await entryRow([1, 1, '1/6', 1]);
  assert.equal(await taskDetails.locator('.task-step-item.state-completed').count(), 1, 'live state update changes header and open details together');
  await page.evaluate(() => { window.__pending.tasks.value = [{ id: 'fixture-task', subject: '测试任务', state: 'in_progress' }]; });
  await entryRow([1, 1, '1/1', 1]);
  await entryTriggers()[3].click();
  assert.deepEqual(await page.evaluate(() => window.__pending.processOpenCalls), ['open'], 'process chip directly invokes onOpen');
  assert.equal(await taskDetails.count(), 0, 'opening processes closes the task detail');
  assert.equal(await page.getByRole('dialog').filter({ hasText: '测试进程' }).count(), 0, 'process chip does not render a legacy popup');
  for (const key of ['Enter', 'Space']) {
    await entryTriggers()[3].focus(); await page.keyboard.press(key);
  }
  assert.deepEqual(await page.evaluate(() => window.__pending.processOpenCalls), ['open', 'open', 'open'], 'process chip supports Enter and Space activation');

  await page.evaluate(() => { window.__pending.floatingEnabled.value = true; });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    for (let i = 0; i < 2; i++) {
      const trigger = page.getByRole('complementary', { name: `浮动待办夹具 ${i}`, exact: true }).getByRole('button');
      const details = page.getByRole('dialog').filter({ hasText: `浮动任务 ${i}` });
      await trigger.focus(); await page.keyboard.press('Space');
      await details.waitFor(); await frames();
      let anchor = await box(trigger), popover = await box(details);
      const expectedLeft = Math.min(Math.max(12, anchor.x), 1100 - popover.width - 12);
      assert.ok(Math.abs(popover.x - expectedLeft) <= 1, `${theme}: floating task ${i} starts at anchor left or clamps to viewport padding`);
      assert.equal(await details.evaluate(el => el.parentElement === document.body), true, 'floating task is teleported');
      if (i === 0) {
        assert.ok(Math.abs(popover.x - anchor.x) <= 1, 'wide-screen floating task uses anchor left, rather than center');
        assert.ok(Math.abs(popover.y + popover.height + 8 - anchor.y) <= 1, 'floating task opens above when there is room');
      } else {
        assert.ok(Math.abs(popover.x + popover.width - (1100 - 12)) <= 1, 'right-edge floating task clamps to 12px viewport padding');
        assert.ok(Math.abs(popover.y - (anchor.y + anchor.height + 8)) <= 1, 'insufficient room above falls back below the anchor');
        await page.setViewportSize({ width: 320, height: 850 }); await frames();
        anchor = await box(trigger); popover = await box(details);
        assert.ok(popover.x >= 11 && popover.x + popover.width <= 309, 'narrow floating task stays within viewport padding');
        assert.ok(Math.abs(popover.x - Math.min(anchor.x, 320 - popover.width - 12)) <= 1, 'resize recomputes floating left position');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'floating tasks cause no horizontal overflow');
        await page.setViewportSize({ width: 1100, height: 850 }); await frames();
        popover = await box(details);
        assert.ok(Math.abs(popover.x + popover.width - 1088) <= 1, 'floating task follows resize back to wide viewport');
      }
      await trigger.focus(); await page.keyboard.press('Enter');
      await details.waitFor({ state: 'hidden' });
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'keyboard closes floating task again');
    }
  }
  await page.evaluate(() => { window.__pending.floatingEnabled.value = false; document.documentElement.classList.remove('dark'); });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.getByRole('textbox', { name: '聊天输入', exact: true }).focus();
  await page.mouse.move(0, 0); await frames();
  const motionState = () => expand.evaluate(el => el.getAnimations({ subtree: true }).map(animation => ({
    state: animation.playState, duration: animation.effect.getTiming().duration,
    iterations: animation.effect.getTiming().iterations === Infinity ? 'infinite' : animation.effect.getTiming().iterations,
    keyframes: animation.effect.getKeyframes().map(frame => ({ opacity: frame.opacity, filter: frame.filter, boxShadow: frame.boxShadow })),
  })));
  const breathing = await motionState();
  assert.ok(breathing.some(animation => animation.state === 'running' && animation.duration === 2400 && animation.iterations === 'infinite'), 'pending icon has a visible 2.4s breathing rhythm');
  assert.ok(breathing.some(animation => Math.min(...animation.keyframes.map(frame => Number(frame.opacity))) <= 0.35), 'breathing has a clearly visible opacity range');
  assert.ok(breathing.some(animation => animation.keyframes.every(frame => frame.filter?.includes('drop-shadow')) && new Set(animation.keyframes.map(frame => frame.filter)).size > 1), 'icon-shaped glow changes softly with the breathing rhythm');
  assert.ok(breathing.every(animation => animation.keyframes.every(frame => !frame.filter?.includes('brightness') && (!frame.boxShadow || frame.boxShadow === 'none'))), 'glow has no brightness flash or expanding circular shadow');
  const breathingStart = await box(expand);
  await expand.evaluate(el => { for (const animation of el.getAnimations({ subtree: true })) animation.currentTime = 1200; });
  await frames();
  const breathingMiddle = await box(expand);
  assert.ok(Math.abs(breathingStart.width - breathingMiddle.width) < 1 && Math.abs(breathingStart.height - breathingMiddle.height) < 1, 'breathing never changes chip layout dimensions');
  await expand.hover(); await frames();
  assert.equal((await motionState()).length, 0, 'hover leaves the icon steady at full visibility');
  await page.screenshot({ path: '/tmp/pendingRequestsPanel-chip.png' });
  await page.mouse.move(0, 0); await frames();
  assert.ok((await motionState()).some(animation => animation.state === 'running'), 'breathing resumes after hover');
  await page.emulateMedia({ reducedMotion: 'reduce' }); await frames();
  assert.equal((await motionState()).length, 0, 'prefers-reduced-motion disables breathing');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expand.click(); await heading.waitFor();
  assert.equal(await panel.getByRole('textbox', { name: '你的回答', exact: true }).last().inputValue(), '末题草稿', 'minimizing preserves answers');
  await panel.getByText(/已回答\s*1\s*\/\s*12/).waitFor();

  await navigateTo(0);
  await panel.getByRole('radio', { name: 'prod', exact: true }).check();
  await navigateTo(1);
  await panel.getByRole('checkbox', { name: '监控', exact: true }).check();
  const textAnswers = panel.getByRole('textbox', { name: '你的回答', exact: true });
  for (let i = 0; i < 10; i++) {
    await navigateTo(i + 2);
    await textAnswers.fill(`草稿 ${i}`);
  }
  await panel.getByText(/已回答\s*12\s*\/\s*12/).waitFor();
  await submit.click(); await panel.getByRole('alert').filter({ hasText: '暂时无法提交' }).waitFor();
  assert.equal(await textAnswers.last().inputValue(), '草稿 9', 'rejected submission preserves draft');
  assert.equal(await submit.isEnabled(), true, 'rejected submission permits retry');
  assert.equal(await panel.getByRole('button', { name: '已提交', exact: true }).count(), 0, 'rejection cannot appear successful');
  await submit.click(); await panel.getByRole('button', { name: '已提交', exact: true }).waitFor();
  assert.equal(await panel.isVisible(), true, 'HTTP acknowledgement alone cannot clear pending');
  assert.equal(confirmations.length, 2);
  assert.deepEqual(confirmations[1], { session_id: 'pending-fixture', block_id: question.block_id, response: { kind: 'tool_result', content: JSON.stringify({ answers: [
    { id: 'environment', answer: 'prod' }, { id: 'checks', answer: ['监控'] }, ...Array.from({ length: 10 }, (_, i) => ({ id: `notes-${i}`, answer: `草稿 ${i}` })),
  ] }), outcome: 'resolved' } });

  // Empty authoritative state removes even a minimized chip; the next batch opens by default.
  await card.getByRole('button', { name: '最小化', exact: true }).click();
  await publish([]); assert.equal(await expand.count(), 0); assert.equal(await card.count(), 0);
  // Commands stay on one line; the dialog preserves exact text and Escape only closes details.
  const detailedCommand = "cat <<'EOF'\n" + 'command-body '.repeat(120) + "\nEOF\nprintf '<done>'";
  for (const language of ['zh-CN', 'en']) {
    await page.evaluate(async language => (await import('/src/composables/useLocale.ts')).setLocale(language), language);
    const commandApproval = { ...approval, block_id: `command-${language}`, request: { ...approval.request,
      tool: { ...approval.request.tool, arguments: { command: detailedCommand, timeout_ms: 998877 } }, escalated: true,
      question: { kind: 'bash_escape', params: { intent: 'inspect workspace' } },
      basis: { code: 'rule_ask', params: { rule_index: 17 } } } };
    await publish([commandApproval]);
    const preview = page.getByRole('button', { name: language === 'en' ? 'View full command' : '查看完整命令', exact: true });
    await preview.waitFor();
    assert.ok((await page.locator('.decision-why').innerText()).includes(language === 'en' ? 'System rules require your decision.' : '系统规则判定需要你的裁决。'));
    assert.equal(await page.locator('.decision-escalated').count(), 0);
    for (const width of [1100, 390]) {
      await page.setViewportSize({ width, height: 850 }); await frames();
      const line = await preview.evaluate(el => { const text = el.querySelector('.decision-command-text'); const r = el.getBoundingClientRect(); return { height: r.height, whiteSpace: getComputedStyle(text).whiteSpace, clipped: text.scrollWidth > text.clientWidth }; });
      assert.ok(line.height <= 36, `${width}px: command is a small single row`);
      assert.equal(line.whiteSpace, 'nowrap');
      assert.equal(line.clipped, true, 'long command is visibly truncated');
    }
    const before = confirmations.length;
    await preview.click();
    const dialog = page.getByRole('dialog', { name: language === 'en' ? 'Command' : '命令', exact: true });
    await dialog.waitFor();
    assert.equal(await dialog.locator('pre').textContent(), detailedCommand, 'full command preserves original newlines and bytes');
    assert.ok(!(await dialog.innerText()).includes('998877'), 'details do not expose other parameters');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(confirmations.length, before, 'Escape in command details does not reject approval');
    await preview.click(); await dialog.waitFor();
    await publish([]);
    await dialog.waitFor({ state: 'hidden' });
  }
  await page.evaluate(async () => (await import('/src/composables/useLocale.ts')).setLocale('zh-CN'));
  await page.setViewportSize({ width: 1100, height: 850 });
  // Approval countdown and minimize action share the top-right header group.
  await publish([{ ...approval, block_id: 'countdown-approval', deadline: Math.floor(Date.now() / 1000) + 600 }]);
  for (const width of [1100, 640, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await frames();
    const layout = await page.locator('.decision-panel').evaluate(el => {
      const header = el.querySelector('header').getBoundingClientRect();
      const countdown = el.querySelector('.decision-deadline-tag').getBoundingClientRect();
      const minimize = el.querySelector('button[aria-label="最小化"]').getBoundingClientRect();
      return { header: { x: header.x, right: header.right, width: header.width }, countdown: { x: countdown.x, right: countdown.right, y: countdown.y, height: countdown.height }, minimize: { x: minimize.x, right: minimize.right, y: minimize.y, height: minimize.height } };
    });
    assert.ok(layout.countdown.x > layout.header.x + layout.header.width / 2, `${width}px: countdown stays on the right`);
    assert.ok(layout.countdown.right <= layout.minimize.x, `${width}px: countdown precedes minimize without overlap`);
    assert.ok(layout.header.right - layout.minimize.right <= 20, `${width}px: actions stay at the right edge`);
    assert.ok(Math.abs(layout.countdown.y + layout.countdown.height / 2 - layout.minimize.y - layout.minimize.height / 2) < 2, `${width}px: countdown and minimize align vertically`);
  }
  await page.setViewportSize({ width: 1100, height: 850 });
  await publish([]);
  const freshQuestion = { ...question, block_id: 'fresh-question' };
  await publish([freshQuestion, approval]); await heading.waitFor(); await geometry();
  const decisions = page.getByRole('region', { name: '工具执行确认', exact: true });
  await decisions.getByText(/\/fixture\/plan.md/).first().waitFor();
  const allow = decisions.getByRole('button', { name: '允许', exact: true });
  await allow.click();
  await decisions.getByRole('button', { name: '已提交', exact: true }).waitFor();
  assert.equal(await decisions.getByRole('button', { name: '已提交', exact: true }).isDisabled(), true, 'acknowledged approval cannot be submitted twice');
  assert.deepEqual(confirmations.at(-1), {
    session_id: 'pending-fixture', block_id: approval.block_id, response: { kind: 'approval', decision: 'approved' },
  });
  assert.deepEqual(await page.evaluate(() => window.__pending.answerCalls.at(-1)), {
    blockId: approval.block_id, kind: 'approval', outcome: 'approved', agentId: 'child-1',
  }, 'the panel preserves the child owner declared by the session snapshot');
  assert.equal(await decisions.isVisible(), true, 'approval remains until authoritative pending changes');
  await card.getByRole('button', { name: '最小化', exact: true }).click();
  await expand.waitFor(); assert.equal((await expand.innerText()).trim(), '2', 'question and approval share one combined total');
  await page.evaluate(() => {
    const { subagents, tasks, processes } = window.__pending;
    subagents.value = [subagents.value[0], { ...subagents.value[0], dispatch_id: 'second-dispatch', child_agent_id: 'child-2', tool_call_id: 'second-dispatch-call' }];
    tasks.value = [tasks.value[0], { ...tasks.value[0], id: 'second-task' }];
    processes.value = [processes.value[0], { ...processes.value[0], process_id: 'second-process' }];
  });
  await entryRow([2, 2, '2/2', 2]);
  await page.screenshot({ path: '/tmp/composer-icon-row.png' });
  await page.setViewportSize({ width: 320, height: 850 });
  await entryRow([2, 2, '2/2', 2]);
  // An extremely constrained content column must wrap intact 18px icons, not squeeze them.
  await page.setViewportSize({ width: 220, height: 850 });
  await entryRow([2, 2, '2/2', 2], { wrapped: true });
  await page.setViewportSize({ width: 1100, height: 850 });
  await page.evaluate(() => {
    for (const key of ['subagents', 'tasks', 'processes']) window.__pending[key].value = window.__pending[key].value.slice(0, 1);
  });
  await entryRow([2, 1, '1/1', 1]);
  const approvalsBeforeHiddenEscape = await page.evaluate(() => window.__pending.answerCalls.filter(call => call.kind === 'approval').length);
  const requestsBeforeHiddenEscape = confirmations.length;
  await page.getByRole('textbox', { name: '聊天输入', exact: true }).focus();
  await page.keyboard.press('Escape'); await frames();
  assert.equal(await page.evaluate(() => window.__pending.answerCalls.filter(call => call.kind === 'approval').length), approvalsBeforeHiddenEscape, 'Escape while minimized never invokes onAnswerApproval');
  assert.equal(confirmations.length, requestsBeforeHiddenEscape, 'Escape while minimized sends no confirmation request');
  await expand.click(); await heading.waitFor();
  await page.evaluate(() => { window.__pending.anchorEnabled.value = false; });
  await card.waitFor({ state: 'hidden' }); await frames();
  assert.equal(await page.evaluate(() => window.__pending.minimized.value), false, 'missing anchor hides the expanded card independently of minimization');
  await page.getByRole('textbox', { name: '聊天输入', exact: true }).focus();
  await page.keyboard.press('Escape'); await frames();
  assert.equal(await page.evaluate(() => window.__pending.answerCalls.filter(call => call.kind === 'approval').length), approvalsBeforeHiddenEscape, 'Escape with a missing anchor never invokes onAnswerApproval');
  assert.equal(confirmations.length, requestsBeforeHiddenEscape, 'Escape with a missing anchor sends no confirmation request');
  await page.evaluate(() => { window.__pending.anchorEnabled.value = true; });
  await heading.waitFor(); await geometry();
  await navigateTo(payload.questions.length - 1);
  await panel.getByRole('textbox', { name: '你的回答', exact: true }).last().fill('混合批次草稿');
  await geometry();

  // Both resizing the window and growing the real input region must recompute the available space.
  await page.setViewportSize({ width: 640, height: 600 });
  await page.evaluate(() => { window.__pending.inputHeight.value = 145; window.__pending.statusHeight.value = 76; });
  await geometry();
  const smallScroll = await findFieldsScroll();
  const smallBefore = { heading: await box(heading), submit: await box(submit) };
  await smallScroll.evaluate(el => { el.scrollTop = el.scrollHeight; }); await frames();
  assert.ok(Math.abs((await box(heading)).y - smallBefore.heading.y) < 2, 'small-window title remains fixed');
  assert.ok(Math.abs((await box(submit)).y - smallBefore.submit.y) < 2, 'small-window footer remains fixed');
  await geometry();

  // At 400px high the fixed controls may exceed a group's budget. Outer scrolling must
  // reveal them, while each long question still retains a nonzero, usable field viewport.
  await page.setViewportSize({ width: 640, height: 400 });
  await publish([{ ...question, block_id: 'tiny-single' }]);
  await geometry();
  async function tinyQuestion(group, label) {
    await navigateTo(payload.questions.length - 1, group);
    const fields = await findFieldsScroll(group);
    const metrics = await fields.evaluate(el => ({ height: el.clientHeight, max: el.scrollHeight - el.clientHeight }));
    assert.ok(metrics.height > 0 && metrics.max > 0, `${label} keeps nonzero scrollable fields: ${JSON.stringify(metrics)}`);
    console.log(`${label}: fields height=${metrics.height}px, scroll range=${metrics.max}px`);
    await fields.evaluate(el => { el.scrollTop = el.scrollHeight; }); await frames();
    assert.ok(await fields.evaluate(el => el.scrollTop > 0), `${label} fields can scroll to the last question`);
    const bottomSubmit = group.getByRole('button', { name: '提交回答', exact: true });
    const bottomSkip = group.getByRole('button', { name: '跳过回答', exact: true });
    await hitVisible(bottomSubmit, `${label} submit`);
    await hitVisible(bottomSkip, `${label} skip`);
    await bottomSkip.click({ trial: true });
  }
  await tinyQuestion(panel.getByRole('article').first(), 'tiny single question');
  await geometry(); await roundedCorners('/tmp/pendingRequestsPanel-tiny-single.png');

  const secondQuestion = { ...question, block_id: 'tiny-second', block: { ...questionBlock, payload: { ...payload, title: '第二组问题' } } };
  await publish([{ ...question, block_id: 'tiny-mixed-question' }, secondQuestion, approval]);
  await geometry();
  assert.equal(await panel.getByRole('article').count(), 2, 'tiny mixed fixture contains two question groups plus approval');
  await tinyQuestion(panel.getByRole('article').nth(0), 'tiny mixed first question');
  await tinyQuestion(panel.getByRole('article').nth(1), 'tiny mixed second question');
  await roundedCorners('/tmp/pendingRequestsPanel-tiny-mixed-footer.png');
  await hitVisible(decisions.getByRole('button', { name: '允许', exact: true }), 'tiny mixed approval');
  await geometry(); await roundedCorners('/tmp/pendingRequestsPanel-tiny-mixed.png');
  // Measure rendered CSS and real text/control geometry, including wrapping and native inputs.
  // Keep this separate from the 12-question fixture so its API/draft assertions stay unchanged.
  const longOption = '保留当前方案，并补充完整的运行环境、备份验证步骤和下一步安排；'.repeat(5);
  const visualQuestion = { ...question, block_id: 'visual-question', block: { ...questionBlock, payload: { title: '随便聊聊', questions: [
    { id: 'visual-single', title: '请选择要讨论的环境与安排', type: 'single_select', options: ['保持现状', longOption] },
    { id: 'visual-multi', title: '可以同时选择多个后续检查项目', type: 'multi_select', options: ['备份', longOption] },
    { id: 'visual-text', title: '补充你的想法和下一步计划', type: 'text' },
  ] } } };
  const visualReports = [];
  async function flatVisual(theme, width) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(theme => {
      document.documentElement.classList.toggle('dark', theme === 'dark');
      window.__pending.inputHeight.value = 90; window.__pending.statusHeight.value = 52;
    }, theme);
    await publish([{ ...visualQuestion, block_id: `visual-question-${theme}-${width}` }, approval]);
    await geometry();
    const options = [], fields = [];
    for (let index = 0; index < 3; index++) {
      await navigateTo(index);
      if (index === 0) await panel.getByRole('radio', { name: '保持现状', exact: true }).check();
      if (index === 1) await panel.getByRole('checkbox', { name: '备份', exact: true }).check();
      if (index === 2) await panel.getByRole('textbox', { name: '你的回答', exact: true }).fill('先验证备份，再讨论下一步。');
      const current = await panel.evaluate(root => {
        const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right }; };
        const css = el => getComputedStyle(el);
        const field = root.querySelector('fieldset'), legend = field.querySelector('legend'), title = field.querySelector('.question-title');
        const textarea = field.querySelector('textarea'), label = field.querySelector('.answer-label');
        return { options: [...root.querySelectorAll('.question-option')].map(el => {
          const input = el.querySelector('input'), text = el.querySelector('span:last-child'), number = el.querySelector('.question-option-number'), style = css(el);
          const inputRect = rect(input), textRect = rect(text), lineHeight = parseFloat(css(text).lineHeight);
          return { text: text.textContent.slice(0, 12), rect: rect(el), font: style.fontSize,
            borders: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth],
            input: inputRect, number: rect(number), lineHeight,
            centerDelta: Math.abs(rect(number).y + rect(number).height / 2 - (textRect.y + lineHeight / 2)),
            lines: textRect.height / lineHeight, background: style.backgroundColor };
        }), field: { legend: rect(legend), title: rect(title), textarea: textarea && rect(textarea), label: label && rect(label), bodyFont: css(root).fontSize },
        overflow: [root, ...root.querySelectorAll('*')].filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
          .map(el => ({ tag: el.tagName, className: el.className, width: el.clientWidth, scroll: el.scrollWidth })) };
      });
      options.push(...current.options); fields.push(current.field);
      assert.deepEqual(current.overflow, [], `${theme} ${width}px question ${index}: no horizontal overflow`);
      await hitVisible(panel.getByRole('group').locator('input, textarea').first(), `${theme} ${width}px question ${index} answer`);
    }
    await panel.getByText(/已回答\s*3\s*\/\s*3/).waitFor();
    const metrics = await card.evaluate(root => {
      const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right }; };
      const css = el => getComputedStyle(el);
      const q = root.querySelector('.question-panel'), d = root.querySelector('.decision-panel');
      return { actions: [...root.querySelectorAll('.question-actions, .decision-actions')].map(el => ({
        rect: rect(el), buttons: [...el.querySelectorAll('button')].map(button => ({ rect: rect(button), font: css(button).fontSize, radius: parseFloat(css(button).borderRadius) })),
      })), question: rect(q), decision: rect(d), backgrounds: [css(q).backgroundColor, css(d).backgroundColor],
      bodyFont: css(q).fontSize, decisionFont: css(d).fontSize, textareaFont: css(q.querySelector('textarea')).fontSize,
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1 };
    });
    const label = `${theme} ${width}px`;
    assert.equal(metrics.bodyFont, metrics.decisionFont, `${label}: shared panel body typography`);
    assert.equal(metrics.textareaFont, metrics.bodyFont, `${label}: free text follows panel typography`);
    assert.equal(metrics.documentOverflow, false, `${label}: no page horizontal overflow`);
    assert.equal(metrics.backgrounds[0], metrics.backgrounds[1], `${label}: panel backgrounds match`);
    assert.ok(Math.abs(metrics.question.x - metrics.decision.x) <= 1 && Math.abs(metrics.question.width - metrics.decision.width) <= 1, `${label}: panels share outer edges`);
    for (const option of options) {
      assert.equal(option.font, metrics.bodyFont, `${label}: option follows panel typography`);
      assert.deepEqual(option.borders, ['0px', '0px', '0px', '0px'], `${label}: flat option has no card border`);
      assert.deepEqual([option.number.width, option.number.height], [21, 22], `${label}: choice has a compact numbered marker`);
      assert.ok(option.input.width >= option.rect.width - 1 && option.input.height >= option.rect.height - 1, `${label}: native choice control covers the entire clickable row`);
      assert.ok(option.centerDelta <= 2, `${label}: marker centers on first text line: ${JSON.stringify(option)}`);
      assert.ok(option.rect.height >= 38, `${label}: options retain usable row height`);
    }
    assert.equal(options.filter(option => option.lines > 1).length, 2, `${label}: single and multi choice both wrap long options`);
    for (const field of fields) {
      assert.ok(field.title.x >= field.legend.x - 1 && field.title.x <= field.legend.right, `${label}: question title stays in the legend`);
      if (field.textarea) assert.ok(Math.abs(field.textarea.x - field.legend.x) <= 1 && Math.abs(field.label.x - field.legend.x) <= 1, `${label}: free-text label and input share the question content edge`);
    }
    for (const action of metrics.actions) {
      assert.equal(action.buttons.length, 2);
      assert.ok(Math.abs(action.buttons[0].rect.y - action.buttons[1].rect.y) <= 1, `${label}: action buttons share row`);
      for (const button of action.buttons) {
        assert.equal(button.font, metrics.bodyFont);
        assert.ok(button.rect.height >= 32 && button.radius >= button.rect.height / 2, `${label}: actions keep usable pill-shaped targets`);
        assert.ok(button.rect.right <= action.rect.right && button.rect.x >= action.rect.x, `${label}: actions fit their footer`);
      }
    }
    await hitVisible(submit, `${label} submit`); await hitVisible(skip, `${label} skip`);
    await decisions.locator('.decision-header').scrollIntoViewIfNeeded();
    await panel.locator('.question-fields').evaluate(el => { el.scrollTop = 0; });
    await frames(); await geometry();
    const screenshot = `/tmp/pendingRequestsPanel-flat-${theme}${width === 640 ? '-640' : ''}.png`;
    await page.screenshot({ path: screenshot });
    visualReports.push({ theme, width, maxCenterDelta: Math.max(...options.map(option => option.centerDelta)), wrappedLines: options.filter(option => option.lines > 1).map(option => option.lines), background: metrics.backgrounds[0], screenshot });
  }
  for (const theme of ['light', 'dark']) for (const width of [1100, 640]) await flatVisual(theme, width);
  assert.notEqual(visualReports[0].background, visualReports[2].background, 'light/dark runs resolve distinct real theme backgrounds');
  console.log('PendingRequestsPanel rendered visual checks:', JSON.stringify(visualReports));
  await publish([]); assert.equal(await card.count(), 0); assert.equal(await expand.count(), 0);
  assert.deepEqual(unexpected, [], 'all API requests must be explicitly fixture-owned');
  assert.deepEqual(errors, [], 'no browser runtime errors');
  console.log('PendingRequestsPanel browser regression passed: scrolling, drafts, API retry, chips, empty batches, mixed requests and bounds.');
} finally {
  await browser.close();
}
