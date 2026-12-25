// Called by forkChat.browser.mjs. Full ChatView, real fork buttons, isolated product/engine fixtures.
import assert from 'node:assert/strict';
import { createEngineConnectionFixture } from './fixtures/engineContext.mjs';
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationItem, observationOpening } from './fixtures/sessionObservation.mjs';

export async function exerciseInheritedSubagents(browser, origin, initialAgent) {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 950 } });
  const page = await context.newPage();
  const errors = [], reads = [], lookups = [], forks = [], unexpected = [];
  page.on('pageerror', error => errors.push(error.message));
  const connection = createEngineConnectionFixture('fixture');
  const ref = { source_session_id: 'engine-A', agent_id: 'A-child', name: 'researcher', task_title: '原始调查任务' };
  const row = id => ({ id, binding_state: 'bound', connection_id: connection.connection_id, product_id: connection.product_id,
    engine_session_id: `engine-${id}`, agent_id: 'main', title: `继承会话 ${id}`, group_name: null, project_id: null, project_path: null,
    pinned: 0, archived: 0, created_at: '', updated_at: '' });
  const sessions = [row('A')];
  let unavailable = false, rejectSourceOwner = false;
  let lookupGate = null, releaseLookup;
  let bMetadataGate = null, releaseBMetadata;
  const holdLookup = () => { lookupGate = new Promise(resolve => { releaseLookup = resolve; }); };
  const entry = (key, kind, payload, seq, runId = 'copied-run') => ({ entry_key: key, kind, payload, seq, last_seq: seq, idx: 0, run_id: runId, step: 1, rev: 1 });
  const checkpointFor = sessionId => `fixture-checkpoint/${sessionId}/copied-run`;
  const runWithCheckpoint = sessionId => entry('copied-run', 'run', {
    outcome: 'completed', started_at: 1, ended_at: 9, rewind_to_seq: 0, fork_to_seq: 9,
    fork_checkpoint_id: checkpointFor(sessionId),
  }, 1);
  const dispatch = (child, title, seq) => entry(`dispatch-${child}`, 'tool.ended', { name: 'DispatchSubagent', call_id: `dispatch-${child}`,
    arguments: { name: 'researcher', task_title: title, task: '完整正文' }, outcome: 'completed',
    message: { content: JSON.stringify({ agent_id: child, status: 'dispatched' }) } }, seq);
  const answer = entry('copied-answer', 'model.call.content', { content: '可以从此回复继续分叉' }, 8);
  const child = (id, title) => ({ agent_id: id, name: 'researcher', label: '调查员', status: 'idle', run_id: null,
    last_title: title, last_outcome: 'completed', suspended: false, parent_call_id: `dispatch-${id}` });
  // A child identity's own agent snapshot is public Engine contract (AgentSnapshot.last_title, required): it is the
  // authoritative receipt for the child's last task title, and the detail panel reads that title from it. Keep the
  // recorded AgentSnapshot shape and carry only the child's identity fields on top of it.
  const childSnapshot = (id, title, extra = {}) => ({ ...initialAgent, ...child(id, title), ...extra });
  const childSnapshots = { 'A-child': childSnapshot('A-child', '原始调查任务') };
  const historicalItems = [
    dispatch('A-child', '原始调查任务', 3),
    entry('historical-send', 'tool.ended', { name: 'SendSubagentMessage', call_id: 'historical-send', arguments: { agent_id: 'A-child', task_title: '补充调查', task: '保留历史续发正文' }, outcome: 'completed', message: { content: JSON.stringify({ status: 'sent' }) } }, 4),
    entry('historical-report', 'inbox.message', { kind: 'subagent_message', origin: { agent_id: 'A-child' }, title: '调查进度', content: '保留中途汇报正文' }, 5),
    entry('historical-inbox', 'inbox.message', { kind: 'subagent_result', origin: { agent_id: 'A-child' }, title: '调查来信', content: '保留历史来信正文' }, 6),
    answer,
  ];
  const itemsFor = id => id === 'C' ? [...historicalItems, dispatch('C-child', 'C新任务', 7)] : historicalItems;
  const childrenFor = id => id === 'A' ? [child('A-child', '原始调查任务')]
    : id === 'C' ? [{ ...child('C-child', 'C新任务'), status: 'running', run_id: 'C-run', last_outcome: null }] : [];
  try {
    await installObservationFixture(page);
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (!path.startsWith('/api/')) return route.continue();
      const body = request.method() === 'GET' ? {} : request.postDataJSON();
      const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (path === '/api/auth/me') return json({ authEnabled: false, user: { userId: 'fixture', username: 'fixture', displayName: 'Fixture' } });
      if (path === '/api/engine-connections') return json({ connections: [connection] });
      if (isSessionCatalogRequest(path)) {
        if (path === '/api/sessions/metadata' && new URL(request.url()).searchParams.get('id') === 'B' && bMetadataGate) await bMetadataGate;
        return fulfillSessionCatalog(route, sessions.filter(item => !(rejectSourceOwner && item.id === 'A')));
      }
      if (path === '/api/sessions/fork') {
        assert.deepEqual(body, { session_id: body.session_id, checkpoint_id: checkpointFor(body.session_id), request_id: body.request_id });
        assert.ok(body.request_id);
        forks.push(body); const id = body.session_id === 'A' ? 'B' : 'C';
        if (!sessions.some(item => item.id === id)) sessions.push(row(id));
        return json({ ...row(id), status: 'created' });
      }
      if (path === '/api/sessions/inherited-subagent-source') {
        lookups.push(body);
        if (lookupGate) await lookupGate;
        assert.equal(body.source_engine_session_id, 'engine-A', 'second fork preserves final source without ancestor lookup');
        return json(unavailable ? { status: 'unavailable' } : { status: 'available', session_id: 'A' });
      }
      if (path === '/api/sessions/timeline/read') {
        reads.push(body);
        const id = body.session_id;
        assert.equal(body.before, undefined);
        if (body.agent_id && body.agent_id !== 'main') {
          assert.equal(id, 'A');
          const agent = childSnapshots[body.agent_id];
          assert.ok(agent);
          return json(observationOpening(id, body.agent_id, { mainAgentId: 'main', agent }));
        }
        const agent = { ...initialAgent, inherited_subagents: id === 'A' ? [] : [ref] };
        const [run, ...items] = [runWithCheckpoint(id), ...itemsFor(id)].map(item => observationItem(item, 'main'));
        if (body.run_id) {
          assert.equal(body.run_id, run.run_id);
          return json({ run, items });
        }
        return json(observationOpening(id, 'main', { agent, items: [run, ...items], subagents: childrenFor(id) }));
      }
      if (path === '/api/subagents') return json({ items: [{ name: 'researcher', state_key: 'researcher', label: '调查员', enabled: true, avatar: { shape: 'star', color: 'blue' } }] });
      if (path === '/api/sessions/accepted-rules') return json({ rules: [] });
      if (path === '/api/sessions/mark-read') return json({ success: true });
      if (path === '/api/sessions/status') return json({ items: [], server_time: new Date().toISOString() });
      if (path === '/api/sessions/processes') return json({ items: [] });
      if (path === '/api/terminals/list') return json({ terminals: [] });
      if (path === '/api/permission/presets') return json({ presets: [] });
      if (path === '/api/devices') return json({ items: [], default_device_id: null });
      if (path === '/api/devices/status') return json({ devices: [], engine_reachable: true });
      if (path === '/api/settings') return json({});
      if (path === '/api/models/model-policy') return json([]);
      if (['/api/projects', '/api/providers', '/api/models', '/api/models/available', '/api/tools', '/api/skills'].includes(path)) return json({ items: [], total: 0 });
      unexpected.push(path); return json({ error: 'Unexpected fixture request' }, 501);
    });
    await page.goto(`${origin}/#/chat/A`);
    await page.getByText('可以从此回复继续分叉', { exact: true }).waitFor();
    assert.equal(await page.getByText('分叉前的子代理', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '从此回复分叉新会话', exact: true }).click();
    await page.waitForURL('**/#/chat/B');
    // In the forked timeline an inherited dispatch reuses the one-line dispatch summary ("创建代理 · 调查员 · 原始调查任务");
    // its only source affordance is the button title / aria-description, never a visible action word.
    const historyCard = () => page.locator('.skeleton-timeline button.tool-row.is-dispatch').filter({ hasText: '原始调查任务' });
    const showHistoryProcess = async () => {
      // Completed runs deliberately show only their pinned answer until the user expands the process.
      const block = page.locator('[data-hv="run-block"][data-hv-run="copied-run"]');
      const head = block.locator(':scope > [data-hv="run-block-head"]');
      await head.waitFor();
      if (await head.getAttribute('aria-expanded') === 'false') await head.click();
      const participants = page.url().includes('/chat/C') ? 2 : 1;
      const label = participants === 2 ? '2 个\\s*调查员' : '调查员';
      const fold = block.getByRole('button', { name: new RegExp(`^协作过程\\s*和\\s*${label}\\s*进行了 ${participants + 3} 次交互$`) });
      await fold.waitFor();
      assert.equal(await fold.count(), 1);
      assert.equal(await fold.locator('.inline-subagent-avatar').count(), 1, 'same definition uses one representative avatar');
      assert.equal(await fold.locator('.chat-icon-agent-interaction').count(), 1);
      if (await fold.getAttribute('aria-expanded') === 'false') {
        assert.equal(await historyCard().count(), 0, 'the folded dispatch is not shown as a separate row');
        await fold.click();
      }
      await historyCard().waitFor();
    };
    // Wait for the child opening and live snapshot for the same target.
    const readChildTimeline = () => page.evaluate(() => {
      const detail = document.querySelector('.sa-detail');
      const instance = detail && [...detail.querySelectorAll('*')].map(element => element.__vueParentComponent)
        .find(component => (component?.type?.__name || component?.type?.name) === 'ChatSkeletonTimeline');
      const exposed = instance?.exposed;
      if (!exposed) return null;
      return { loaded: exposed.loaded?.value ?? null, loading: exposed.loading?.value ?? null, connected: exposed.connected?.value ?? null,
        lastTitle: exposed.agent?.value?.lastTitle ?? null };
    });
    const awaitChildDetail = async (childId, title) => {
      await page.waitForFunction(([sessionId, agentId]) =>
        (window.__observationFixture?.allSubscriptions ?? []).some(request => request.id === sessionId && request.agentId === agentId),
      ['A', childId], { message: `the ${childId} stream request leaves the page (its history page is already consumed)` });
      await page.waitForFunction(() => {
        const detail = document.querySelector('.sa-detail');
        const instance = detail && [...detail.querySelectorAll('*')].map(element => element.__vueParentComponent)
          .find(component => (component?.type?.__name || component?.type?.name) === 'ChatSkeletonTimeline');
        const exposed = instance?.exposed;
        return !!exposed && exposed.loaded?.value === true && exposed.loading?.value === false && exposed.connected?.value === true;
      }, undefined, { message: `the ${childId} timeline instance has consumed both its history page and the initial live snapshot` });
      const consumed = await readChildTimeline();
      assert.deepEqual(consumed, { loaded: true, loading: false, connected: true, lastTitle: title },
        `after both receipts the ${childId} snapshot in effect is the child's own (lastTitle "${title}")`);
      assert.deepEqual((await page.locator('.sa-detail .sa-detail-title').allInnerTexts()).map(text => text.trim()), [title],
        `the ${childId} detail title is "${title}" once both receipts are consumed`);
      // Persistence: re-read the same exposed state and the title across real frames after both receipts are in.
      for (let sample = 0; sample < 8; sample++) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.deepEqual(await readChildTimeline(), { loaded: true, loading: false, connected: true, lastTitle: title },
          `the ${childId} timeline keeps its own snapshot (lastTitle "${title}")`);
        assert.deepEqual((await page.locator('.sa-detail .sa-detail-title').allInnerTexts()).map(text => text.trim()), [title],
          `the ${childId} detail title stays "${title}"`);
      }
      assert.match(page.url(), new RegExp(`#\\/chat\\/A\\?subagent=${childId}$`), 'the restored detail is addressed to the same child identity');
      assert.equal(await page.locator('.sa-detail').count(), 1, 'exactly one child detail is mounted');
      assert.equal(await page.locator('.sa-list-view').count(), 0, 'the panel shows the child detail, not the roster list');
    };
    await showHistoryProcess();
    const send = page.locator('.tool-row-wrap').filter({ hasText: '补充调查' });
    const inbox = page.locator('.inbox-msg').filter({ hasText: '调查来信' });
    const sendButton = send.getByRole('button');
    assert.equal(await sendButton.getAttribute('aria-description'), '在原会话打开');
    assert.equal(await sendButton.getAttribute('aria-expanded'), null);
    assert.equal(await inbox.getByRole('button', { name: '在原会话打开', exact: true }).count(), 0, 'Inbox is read/expand only');
    await send.getByText('调查员', { exact: true }).waitFor();
    await inbox.getByText('调查员', { exact: true }).waitFor();
    await historyCard().getByText('调查员', { exact: true }).waitFor();
    assert.equal(await send.getByText('保留历史续发正文', { exact: true }).count(), 0);
    const progress = page.locator('.inbox-msg').filter({ hasText: '调查进度' });
    await progress.locator('button.inbox-msg-row').click();
    await page.getByText('保留中途汇报正文', { exact: true }).waitFor();
    await inbox.locator('button.inbox-msg-row').click();
    await page.getByText('保留历史来信正文', { exact: true }).waitFor();
    assert.equal(lookups.length, 0, 'rendering references never resolves sources or reads their observation');
    assert.doesNotMatch(await historyCard().innerText(), /状态未知|运行中|完成|耗时|秒|分钟|在原会话打开/);
    assert.match(await historyCard().innerText(), /创建代理.*调查员.*原始调查任务/s, 'the inherited dispatch reads as the same one-line dispatch summary');
    await page.getByRole('button', { name: '从此回复分叉新会话', exact: true }).click();
    await page.waitForURL('**/#/chat/C');
    await showHistoryProcess();
    await page.getByRole('button', { name: '1 个子智能体工作中，点击查看', exact: true }).click();
    const group = page.locator('.sa-section').filter({ has: page.getByText('分叉前的子代理', { exact: true }) });
    await group.waitFor();
    assert.match(await group.innerText(), /调查员.*原始调查任务/s);
    assert.doesNotMatch(await group.innerText(), /在原会话打开/);
    const preceding = await group.evaluate(element => element.previousElementSibling?.textContent);
    assert.match(preceding, /已结束/);
    const geometry = await historyCard().evaluate(row => {
      const task = row.querySelector('.dispatch-row-task'), name = row.querySelector('.dispatch-row-agent-name');
      const avatar = row.querySelector('.dispatch-row-agent .idle-character');
      return { taskLines: task.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(task).lineHeight),
        taskRight: task.getBoundingClientRect().right, rowRight: row.getBoundingClientRect().right,
        avatarWidth: avatar?.getBoundingClientRect().width ?? null, sourceActionCount: row.querySelectorAll('.inherited-subagent-action').length,
        statusAndDuration: row.querySelectorAll('.sa-state, .sa-run-elapsed').length,
        arrow: row.querySelectorAll('.chat-icon-arrow-right').length,
        title: row.getAttribute('title'), description: row.getAttribute('aria-description') };
    });
    assert.ok(geometry.taskLines <= geometry.lineHeight + 1);
    assert.ok(geometry.taskRight <= geometry.rowRight);
    assert.equal(geometry.avatarWidth, 16, 'the inherited summary carries the same static 16px subagent icon');
    assert.equal(geometry.sourceActionCount, 0);
    assert.equal(geometry.statusAndDuration, 0, 'no status or duration trails the inherited summary');
    assert.equal(geometry.arrow, 1, 'the inherited row shows a source navigation arrow');
    assert.equal(geometry.title, '在原会话打开', 'the source action lives in the button title, not in visible copy');
    assert.equal(geometry.description, '在原会话打开', 'the source action is also exposed to assistive technology');
    assert.equal(lookups.length, 0);
    assert.equal(reads.some(body => body.session_id !== 'A' && body.agent_id === 'A-child'), false);
    await page.reload();
    await showHistoryProcess();
    await sendButton.click();
    await page.waitForURL('**/#/chat/A?subagent=A-child');
    await awaitChildDetail('A-child', '原始调查任务');
    assert.ok(reads.some(body => body.session_id === 'A' && body.agent_id === 'A-child'));
    assert.equal(lookups.length, 1);
    assert.equal(lookups[0].session_id, 'C');
    // A reload re-reads the child identity's own snapshot; the restored detail must settle on that same title and identity.
    const childReadsBeforeReload = reads.filter(body => body.session_id === 'A' && body.agent_id === 'A-child').length;
    await page.reload();
    await awaitChildDetail('A-child', '原始调查任务');
    assert.ok(reads.filter(body => body.session_id === 'A' && body.agent_id === 'A-child').length > childReadsBeforeReload,
      'the reload re-reads the child identity rather than reusing the pre-reload detail');
    await page.goto(`${origin}/#/chat/C`);
    await showHistoryProcess();
    const draft = page.locator('.input-area .cm-content[contenteditable="true"]').first();
    await draft.fill('保留来源失败草稿');
    unavailable = true;
    await historyCard().click();
    await page.getByText('来源会话不可用：已删除、归档或没有访问权限', { exact: true }).waitFor();
    assert.match(page.url(), /#\/chat\/C$/);
    assert.match(await draft.innerText(), /保留来源失败草稿/);
    unavailable = false; rejectSourceOwner = true;
    await historyCard().click();
    await page.getByText('暂时无法打开会话，请稍后重试', { exact: true }).waitFor();
    assert.match(page.url(), /#\/chat\/C$/);
    assert.match(await draft.innerText(), /保留来源失败草稿/);
    rejectSourceOwner = false;
    await page.locator('.el-message').first().waitFor({ state: 'hidden' });
    holdLookup();
    let pendingLookup = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/inherited-subagent-source'));
    await historyCard().click(); await pendingLookup;
    bMetadataGate = new Promise(resolve => { releaseBMetadata = resolve; });
    const bMetadataStarted = page.waitForRequest(request => {
      const url = new URL(request.url());
      return url.pathname === '/api/sessions/metadata' && url.searchParams.get('id') === 'B';
    });
    await page.evaluate(() => { void document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({ name: 'chat', params: { sessionId: 'B' } }); });
    await bMetadataStarted;
    assert.match(page.url(), /#\/chat\/C$/, 'B intent has started but its ownership guard has not committed');
    const sourceReadsBeforeStaleReply = reads.filter(body => body.session_id === 'A').length;
    const oldSessionResponse = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/inherited-subagent-source'));
    releaseLookup(); lookupGate = null;
    await oldSessionResponse;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.match(page.url(), /#\/chat\/C$/, 'obsolete source lookup cannot replace the pending B navigation with A');
    assert.equal(reads.filter(body => body.session_id === 'A').length, sourceReadsBeforeStaleReply);
    assert.equal(await page.getByText('来源会话不可用：已删除、归档或没有访问权限', { exact: true }).count(), 0);
    releaseBMetadata(); bMetadataGate = null;
    await page.waitForURL('**/#/chat/B');
    await page.goto(`${origin}/#/chat/C`); await showHistoryProcess();
    holdLookup();
    pendingLookup = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/inherited-subagent-source'));
    await historyCard().click(); await pendingLookup;
    await page.evaluate(async () => { const scope = await import('/src/utils/userScope.ts'); scope.adoptUserScope('another-owner'); });
    unavailable = true;
    const oldAccountResponse = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/inherited-subagent-source'));
    releaseLookup(); lookupGate = null;
    await oldAccountResponse;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.match(page.url(), /#\/chat\/C$/);
    assert.equal(await page.getByText('来源会话不可用：已删除、归档或没有访问权限', { exact: true }).count(), 0);
    assert.deepEqual(forks.map(body => body.session_id), ['A', 'B']);
    assert.equal(reads.some(body => body.session_id !== 'A' && body.agent_id === 'A-child'), false);
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
    console.log('PASS inherited subagents: real A→B→C fork buttons, static refs/cards/group, click-only source lookup, source child focus/refresh, unavailable and owner guard preserve drafts');
  } finally { await context.close(); }
}
