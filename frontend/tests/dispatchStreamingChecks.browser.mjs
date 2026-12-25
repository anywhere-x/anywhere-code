// Called by currentToolCards.browser.mjs after source freeze; owns a separate page/context and all API I/O.
import assert from "node:assert/strict";
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { observationOpening } from './fixtures/sessionObservation.mjs';

/**
 * Avatar expectations for the seeded catalogue, computed in the browser from the real module so they follow
 * the name hash instead of a copied shape. Avatars are not configurable: the stale `avatar` on the seeded
 * entries is ignored. The colour is resolved through the real CSS variables, because two definitions can
 * share a shape (canonical-researcher and reviewer are both `cloud`) and only the colour tells them apart.
 */
async function avatarExpectations(page) {
    // Avatars are name hashes of the resolved definition; the stale `avatar` on the seeded catalogue
    // entries is ignored. Expectations come from the real module so they follow the hash, and each is
    // checked to differ from the decoys it must not resolve to.
    const looks = await page.evaluate(async () => {
      const { defaultAgentAvatar } = await import('/src/utils/agentAvatar.ts');
      return Object.fromEntries(['researcher', 'canonical-researcher', 'decoy', 'reviewer'].map(name => [name, defaultAgentAvatar(name)]));
    });
    const cssColor = await page.evaluate(async () => {
      const { AVATAR_COLOR_VALUES } = await import('/src/utils/agentAvatar.ts');
      const probe = document.createElement('span'); document.body.append(probe);
      const resolved = Object.fromEntries(Object.entries(AVATAR_COLOR_VALUES).map(([name, value]) => { probe.style.color = value; return [name, getComputedStyle(probe).color]; }));
      probe.remove(); return resolved;
    });
    const identityOf = name => ({ shape: looks[name].shape, color: cssColor[looks[name].color] });
    assert.notDeepEqual(identityOf('canonical-researcher'), identityOf('decoy'), 'fixture precondition: the canonical definition and the same-label decoy hash differently');
    assert.notDeepEqual(identityOf('canonical-researcher'), identityOf('reviewer'), 'fixture precondition: canonical-researcher and reviewer look different');
    assert.notDeepEqual(identityOf('researcher'), identityOf('canonical-researcher'), 'fixture precondition: the named and the canonical definition hash differently');
  return { looks, cssColor, identityOf };
}

export async function exerciseDispatchStreaming(browser, origin) {
  const context = await browser.newContext({ locale: "zh-CN", reducedMotion: 'no-preference' });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const fixtureUrl = `${origin}/dispatch-streaming-fixture`;
  try {
    await page.route(fixtureUrl, route => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><body><div id="app"></div><div id="dispatch-stream-host" style="width:650px;padding:8px"></div></body></html>' }));
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith('/api/')) return route.continue();
      return route.fulfill({ status: path === "/api/subagents" ? 200 : 501, contentType: "application/json", body: path === "/api/subagents" ? '{"items":[]}' : '{}' });
    });
    await page.goto(fixtureUrl);
    await page.evaluate(async () => {
      await import('/src/styles/common.css');
      await import('/src/styles/theme/light.css');
      const { createApp, h, shallowRef, nextTick } = await import('/node_modules/.vite/deps/vue.js');
      const source = await (await fetch('/src/stores/app.ts')).text();
      const { createPinia } = await import(source.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
      const { applyLiveOp, emptyLiveDocument, toItem, projectWithLive } = await import('/tests/fixtures/chatProjection.ts');
      const { chatViewPolicy } = await import('/src/view/timelinePolicy.ts');
      const { renderContentItem } = await import('/src/view/renderers.ts');
      const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
      const { setRenderPinia, setAppContext } = await import(rendererSource.match(/from "([^"]*vueRender.ts[^"]*)"/)[1]);
      const { indexDispatchFacts } = await import('/src/components/chat/dispatchCardView.ts');
      const dispatchSource = await (await fetch('/src/components/chat/toolcards/cards/DispatchSubagentCard.vue')).text();
      const { subagentsCache } = await import(dispatchSource.match(/from "([^"]*\/caches\/resources\.ts[^"]*)"/)[1]);
      const { setLocale } = await import('/src/composables/useLocale.ts');
      const { vScan } = await import('/src/directives/scan.ts');
      const { appStorage } = await import('/src/utils/appStorage.ts');
      appStorage.setItem('anywhere.auth.token', 'dispatch-fixture-token');
      setLocale('zh-CN');
      const { useSubagents } = await import('/src/composables/useSubagents.ts');
      const { default: SubagentDockPanel } = await import('/src/components/chat/SubagentDockPanel.vue');
      subagentsCache.set([
        { state_key: 'product/researcher', name: 'researcher', label: '流式研究员', enabled: true, avatar: { shape: 'star', color: 'blue' } },
        { state_key: 'product/canonical-researcher', name: 'canonical-researcher', label: '真实研究员', enabled: false, avatar: { shape: 'flower', color: 'orange' } },
        { state_key: 'product/decoy', name: 'decoy', label: '真实研究员', enabled: true, avatar: { shape: 'bean', color: 'green' } },
      ]);
      const snapshot = shallowRef([]);
      let subagentApi;
      const app = createApp({ setup() {
        subagentApi = useSubagents({ currentSessionId: () => null, snapshot, revealPanel: () => {}, notifyError: () => {} });
        return () => h(SubagentDockPanel, { active: true,
          activeSubagents: subagentApi.activeSubagents.value,
          finishedSubagents: subagentApi.finishedSubagents.value,
          focus: subagentApi.subagentFocus.value,
        });
      } });
      const pinia = createPinia();
      app.use(pinia); app.directive('scan', vScan); app.use((await import('/src/i18n/index.ts')).i18n).mount('#app');
      setRenderPinia(pinia); setAppContext(app._context);
      const host = document.getElementById('dispatch-stream-host');
      const facts = shallowRef(new Map());
      const opened = [];
      const callId = 'call_dispatch_stream_fixture', key = `live:tool_call:${callId}`;
      let live = emptyLiveDocument(), rev = 0, entry = null, dispose;
      const args = { name: 'researcher', task_title: '逐步准备任务', task: '完整任务正文，不能顶替短标题' };
      const active = { dispatch_id: 'dispatch-stream', child_agent_id: 'child-stream', tool_call_id: callId,
        task: args.task_title, mode: 'async', state: 'running', first_round_state: null, first_round_known: true,
        dispatch_run_id: 'dispatch-run-stream', agent_kind: 'template', agent_label: '真实研究员', agent_name: 'product/canonical-researcher',
        created_at: '2026-11-13T01:00:00Z', started_at: '2026-11-13T01:00:01Z',
        first_round_started_at: '2026-11-13T01:00:01Z', first_round_finished_at: null, awaits_product: false, todos: [] };
      let firstRow;
      const paint = async () => {
        const fact = facts.value.get(callId);
        snapshot.value = fact ? [{ agentId: active.child_agent_id, parentCallId: callId,
          status: fact.dispatchPhase || 'running', runId: 'latest-run', name: fact.agentName, label: fact.agentLabel,
          lastTitle: active.task, lastOutcome: null, startedAt: active.started_at, finishedAt: null,
          awaitsProduct: false, todos: [], resultPreview: '', lastReason: '',
          dispatchRun: fact.firstRoundKnown ? { parentCallId: callId, triggerRequestId: 'creating-delivery',
            runId: fact.dispatchRunId, outcome: fact.firstRoundState, startedAt: fact.firstRoundStartedAt,
            finishedAt: fact.firstRoundFinishedAt } : null,
        }] : [];
        const node = entry ? toItem(entry, chatViewPolicy) : projectWithLive([], live, chatViewPolicy)[0];
        dispose = renderContentItem(node, host, { sessionId: 'dispatch-fixture', currentDeviceId: 'local',
          provides: { subagentFacts: facts }, onSubagentOpen: view => { opened.push(view); subagentApi.openSubagentFromCard(view); } });
        await nextTick();
        const row = host.querySelector('button');
        if (!firstRow) firstRow = row;
        return { sameRow: firstRow === row, id: node.callId, text: host.textContent, opened, height: row.getBoundingClientRect().height };
      };
      window.__dispatchFixture = {
        async put() {
          live = applyLiveOp(live, { rev: ++rev, op: 'put', item: { key, kind: 'tool_call', name: 'DispatchSubagent', call_id: callId, run_id: 'parent-run', step: 1, started_at: 1794531600, arguments: '' } }).doc;
          return paint();
        },
        async append(text) {
          live = applyLiveOp(live, { rev: ++rev, op: 'append', key, field: 'arguments', offset: Array.from(live.items[key].arguments).length, text }).doc;
          return paint();
        },
        async dispatch() {
          entry = { entry_key: `tool:${callId}`, kind: 'tool.dispatched', rev: ++rev, seq: 2, idx: 0, last_seq: 2,
            run_id: 'parent-run', step: 1, replaces: [key], payload: { name: 'DispatchSubagent', call_id: callId, arguments: args } };
          return paint();
        },
        async receipt() {
          entry = { ...entry, kind: 'tool.ended', rev: ++rev, payload: { ...entry.payload, outcome: 'completed',
            message: { content: JSON.stringify({ agent_id: 'child-stream', status: 'dispatched' }) } } };
          return paint();
        },
        async created() {
          facts.value = indexDispatchFacts([{ ...active, state: 'created', dispatch_phase: 'dispatched', first_round_known: false, dispatch_run_id: null, first_round_started_at: null }], []);
          return paint();
        },
        async run() { facts.value = indexDispatchFacts([active], []); return paint(); },
        back() { subagentApi.focusSubagentPanel(); },
        async end() {
          facts.value = indexDispatchFacts([{ ...active, first_round_state: 'completed', first_round_finished_at: '2026-11-13T01:00:03Z' }], []);
          return paint();
        },
        async legacy() {
          facts.value = indexDispatchFacts([{ ...active, first_round_known: false, dispatch_run_id: null }], []);
          return paint();
        },
        opened: () => opened,
        cleanup() { dispose?.(); app.unmount(); setAppContext(null); setRenderPinia(null); },
      };
    });
    const step = (method, value) => page.evaluate(async ({ method, value }) => window.__dispatchFixture[method](value), { method, value });
    const card = page.locator('#dispatch-stream-host');
    const button = card.getByRole('button');
    const detailsArrow = button.locator('.chat-icon-arrow-right');
    const task = card.locator('.dispatch-row-task');
    const agent = card.locator('.dispatch-row-agent');
    const agentName = card.locator('.dispatch-row-agent-name');
    const placeholder = '任务交代中', taskTitle = '逐步准备任务', streamAgent = '流式研究员', canonicalAgent = '真实研究员';
    // One-line summary in every phase: action · [static 16px avatar] agent · task. Nothing trails the row and nothing animates —
    // except the action word's sweep while the model is still streaming this call's arguments (`expectedScans` 1): the same
    // in-progress cue every other tool row gives, and a text-only overlay, so the row height never changes.
    const stable = result => { assert.equal(result.sameRow, true, 'all phases patch the same dispatch row'); assert.equal(result.id, 'call_dispatch_stream_fixture'); return result.height; };
    const assertQuiet = async (label, expectedScans = 0) => {
      const quiet = await card.evaluate(root => {
        const row = root.querySelector('button');
        const overlays = [row, ...row.querySelectorAll('*')].filter(element => {
          const style = getComputedStyle(element, '::after');
          return style.content !== 'none' && style.content !== 'normal' && /linear-gradient/.test(style.maskImage);
        }).length;
        return { trailing: root.querySelectorAll('.sa-state, .sa-run-elapsed, .sa-run-todo').length,
          scans: root.querySelectorAll('.is-scan').length, overlays, animations: row.getAnimations({ subtree: true }).filter(a => !(a instanceof CSSTransition) && a.playState === 'running').length };
      });
      // The sweep is exactly one overlay copy of the action word and its one running animation; nothing else may move.
      assert.deepEqual(quiet, { trailing: 0, scans: expectedScans, overlays: expectedScans, animations: expectedScans },
        `${label}: no status, duration or activity row; sweep only while streaming (${expectedScans})`);
      if (expectedScans) {
        const swept = await card.evaluate(root => {
          const scan = root.querySelector('.is-scan');
          return { text: scan.textContent.trim(), row: scan.closest('.dispatch-row-action') !== null };
        });
        assert.deepEqual(swept, { text: '创建代理', row: true }, `${label}: only the action word sweeps`);
      }
    };
    const assertSummary = async label => {
      const summary = await card.evaluate(root => {
        const action = root.querySelector('.dispatch-row-action'), avatar = root.querySelector('.dispatch-row-agent .idle-character');
        const task = root.querySelector('.dispatch-row-task'), row = root.querySelector('button');
        const summary = task.parentElement;
        const stray = [...summary.children].filter(element => !element.matches('.dispatch-row-action, .tool-state-sep, .dispatch-row-agent, .dispatch-row-task')).map(element => element.className);
        return { action: action.textContent.trim(), avatar: avatar ? `${avatar.getBoundingClientRect().width}x${avatar.getBoundingClientRect().height}` : null,
          avatarState: avatar?.dataset.state ?? null, stray, overflow: row.scrollWidth > row.clientWidth + 1 };
      });
      assert.equal(summary.action, '创建代理', `${label}: the row leads with the action word`);
      assert.deepEqual(summary.stray, [], `${label}: nothing but action, agent and task is rendered inside the row`);
      assert.equal(summary.overflow, false, `${label}: the row fits its host`);
      if (summary.avatar !== null) assert.equal(summary.avatar, '16x16', `${label}: the subagent icon is a static 16px avatar`);
      assert.equal(summary.avatarState, summary.avatar ? 'idle' : null, `${label}: the summary avatar never carries a working state`);
      return summary;
    };
    const putHeight = stable(await step('put'));
    assert.equal(await task.textContent(), placeholder);
    assert.equal(await agent.count(), 0, 'no agent segment before any name has streamed');
    assert.equal(await button.isDisabled(), true);
    await assertQuiet('stream put', 1);
    await assertSummary('stream put');
    stable(await step('append', '{"name":"resear'));
    assert.equal(await task.textContent(), placeholder);
    assert.equal(await agent.count(), 0, 'an unfinished name is never used as an identity');
    assert.doesNotMatch(await card.innerText(), /resear|undefined|\{"/);
    stable(await step('append', 'cher","task_title":"逐步'));
    await agentName.getByText(streamAgent, { exact: true }).waitFor();
    assert.equal(await task.textContent(), placeholder, 'a half-closed title keeps the task placeholder after the display name is known');
    assert.doesNotMatch(await card.innerText(), /researcher/, 'the internal name is never used as a task placeholder');
    assert.equal(await card.getByText('逐步', { exact: true }).count(), 0);
    const namedHeight = stable(await step('append', '准备任务","task":"完整任务'));
    assert.equal(await task.textContent(), taskTitle);
    assert.equal(await card.getByText(placeholder, { exact: true }).count(), 0, 'the closed title replaces the placeholder before the argument object closes');
    assert.equal(namedHeight, putHeight, 'showing the agent name and avatar does not resize the row');
    stable(await step('append', '正文，不能顶替短标题"}'));
    assert.equal(await task.textContent(), taskTitle);
    assert.equal(await task.getAttribute('title'), '完整任务正文，不能顶替短标题', 'hovering the task keeps the complete streamed instruction');
    assert.equal(await button.isDisabled(), true);
    stable(await step('dispatch'));
    assert.equal(await task.textContent(), taskTitle);
    assert.equal(await button.isDisabled(), true, 'issued metadata without a child ID never opens another agent');
    assert.equal(await detailsArrow.count(), 0, 'no arrow before details can open');
    stable(await step('receipt'));
    assert.equal(await task.textContent(), taskTitle);
    assert.equal(await button.isEnabled(), true);
    await detailsArrow.waitFor({ state: 'visible' });
    assert.doesNotMatch(await card.innerText(), /完整任务正文|agent_id|undefined/);
    await button.click();
    assert.equal((await page.evaluate(() => window.__dispatchFixture.opened())).at(-1).childAgentId, 'child-stream');
    const preparingHeight = stable(await step('created'));
    assert.equal(await task.textContent(), taskTitle);
    const { looks, cssColor, identityOf } = await avatarExpectations(page);
    assert.equal(preparingHeight, putHeight, 'preparing keeps the same one-line height as the streamed row');
    for (const reducedMotion of ['no-preference', 'reduce']) {
      await page.emulateMedia({ reducedMotion });
      await assertQuiet(`created child (${reducedMotion})`);
      const still = await card.locator('.idle-character').evaluate(async element => {
        const frames = new Set([element.innerHTML]);
        for (let frame = 0; frame < 10; frame++) { await new Promise(requestAnimationFrame); frames.add(element.innerHTML); }
        return frames.size;
      });
      assert.equal(still, 1, `${reducedMotion}: the 16px avatar does not animate while preparing`);
    }
    await assertSummary('created child');
    // Starting the creating run changes nothing visible: same row, same height, no badge, no activity line.
    const runningHeight = stable(await step('run'));
    assert.equal(runningHeight, putHeight, 'starting the creating run does not resize the dispatch row');
    assert.equal(await task.textContent(), taskTitle);
    await agentName.getByText(canonicalAgent, { exact: true }).waitFor();
    assert.equal(await agentName.getByText(streamAgent, { exact: true }).count(), 0, 'the observed canonical definition replaces the streamed name');
    for (const reducedMotion of ['no-preference', 'reduce']) {
      await page.emulateMedia({ reducedMotion });
      await assertQuiet(`running (${reducedMotion})`);
      assert.equal(await card.getByText('正在工作中…', { exact: true }).count(), 0, `${reducedMotion}: no running activity copy is rendered`);
      assert.equal((await card.evaluate(root => root.querySelector('button').getBoundingClientRect().height)), putHeight, `${reducedMotion}: the running card keeps the one-line height`);
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await assertSummary('running');
    await step('back');
    const avatarIdentity = locator => locator.evaluate(element => ({ shape: element.dataset.shape, color: getComputedStyle(element).color }));
    const leftAvatar = card.locator('[data-shape]');
    const rightAvatar = page.locator('#app .sa-list-avatar');
    assert.deepEqual(await avatarIdentity(leftAvatar), identityOf('canonical-researcher'), 'observed canonical definition wins over args and matching labels');
    for (const decoy of ['researcher', 'decoy', 'reviewer']) assert.notDeepEqual(await avatarIdentity(leftAvatar), identityOf(decoy), `the dispatch avatar is not ${decoy}'s`);
    assert.deepEqual(await avatarIdentity(rightAvatar), await avatarIdentity(leftAvatar), 'dock list and dispatch resolve the same disabled definition');
    stable(await step('end'));
    // The first round settles quietly: the row is unchanged and still opens the real child.
    assert.equal(await task.textContent(), taskTitle);
    await assertQuiet('completed');
    assert.equal((await card.evaluate(root => root.querySelector('button').getBoundingClientRect().height)), putHeight, 'settling keeps the one-line height');
    await button.click();
    await page.locator('#app .sa-detail-heading').getByText(canonicalAgent, { exact: true }).waitFor();
    assert.deepEqual(await avatarIdentity(page.locator('#app .sa-detail-heading [data-shape]')), await avatarIdentity(leftAvatar), 'settled focus snapshot retains the canonical definition identity');
    stable(await step('legacy'));
    assert.equal(await agentName.textContent(), canonicalAgent);
    assert.equal(await task.textContent(), taskTitle);
    await assertQuiet('unknown');
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.__dispatchFixture.cleanup());
    console.log('PASS DispatchSubagent streaming: one-line summary patched in place across every phase, closed-field title and identity, complete task tooltip, safe details, dock identity parity, and no status/duration/activity/sweep in any motion preference');
  } finally {
    await context.close();
  }
  await exerciseSubagentDetailLifecycle(browser, origin);
}

/** A separate document owns the real workbench, dock, detail and child timeline; only transport is synthetic. */
async function exerciseSubagentDetailLifecycle(browser, origin) {
  const context = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'no-preference', viewport: { width: 1100, height: 850 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [], unexpected = [], reads = [], stops = [];
  page.on('pageerror', error => errors.push(error.message));
  const fixtureUrl = `${origin}/subagent-detail-lifecycle-fixture`;
  const catalog = [
    { state_key: 'product/researcher', name: 'researcher', label: '原目录研究员', enabled: true, avatar: { shape: 'star', color: 'blue' } },
    { state_key: 'product/canonical-researcher', name: 'canonical-researcher', label: '当前目录研究员', enabled: false, avatar: { shape: 'flower', color: 'orange' } },
    { state_key: 'product/decoy', name: 'decoy', label: '当前目录研究员', enabled: true, avatar: { shape: 'bean', color: 'green' } },
    { state_key: 'product/reviewer', name: 'reviewer', label: 'B审查员', enabled: true, avatar: { shape: 'gem', color: 'pink' } },
  ];
  const directoryRow = (session, overrides = {}) => ({
    agent_id: `child-${session}`, parent_call_id: `call-${session}`, name: session === 'A' ? 'product/researcher' : 'product/reviewer',
    label: session === 'A' ? '原目录研究员' : 'B审查员', status: 'running', run_id: `run-${session}`,
    last_title: `${session}目录的旧任务`, last_outcome: null, suspended: false, awaits_product: true,
    started_at: 1794531600, finished_at: null, todos: [], result_preview: '', last_reason: '', ...overrides,
  });
  const directories = { A: [directoryRow('A')], B: [directoryRow('B')] };
  const agent = (title, overrides = {}) => ({
    rev: 1, status: 'running', run_id: 'child-run', last_title: title, last_outcome: null, suspended: false,
    config_request_id: null, pending_config_request_id: null, stage: null, step: 1, tool_sources: [],
    model: null, permission: null, workspace: { id: '', cwd: '', list: [] }, context_usage: null, last_call: null,
    todos: [], inherited_subagents: [], metadata: null, ...overrides,
  });
  const snapshots = { A: agent('A child HTTP运行标题'), B: agent('B child HTTP完成标题', { status: 'idle', last_outcome: 'completed' }) };
  const opening = (sessionId, pending = []) => {
    const agent = snapshots[sessionId];
    const result = observationOpening(sessionId, `child-${sessionId}`, {
      mainAgentId: 'main', agent, pending,
      runId: agent.status === 'running' ? agent.run_id : undefined,
    });
    result.observation_cursor = `child-${sessionId}-${agent.rev}`;
    return result;
  };
  let releaseInitialRead;
  const initialReadGate = new Promise(resolve => { releaseInitialRead = resolve; });
  let holdInitialRead = true;
  try {
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (url.origin !== new URL(origin).origin) {
        unexpected.push({ url: url.href, reason: 'external network' });
        return route.abort('blockedbyclient');
      }
      if (url.href === fixtureUrl) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><main id="app" style="width:760px;height:700px"></main></body></html>' });
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (url.pathname === '/api/subagents') return json({ items: catalog });
      const body = request.method() === 'GET' ? {} : request.postDataJSON();
      if (url.pathname === '/api/sessions/timeline/read' && ['A', 'B'].includes(body.session_id) && body.agent_id === `child-${body.session_id}`) {
        reads.push(body);
        if (holdInitialRead && body.session_id === 'A') await initialReadGate;
        return json(opening(body.session_id));
      }
      if (url.pathname === '/api/sessions/subagents/stop' && ['A', 'B'].includes(body.session_id) && body.agent_id === `child-${body.session_id}`) {
        stops.push(body);
        return json({ status: 'stopping' });
      }
      unexpected.push({ path: url.pathname, body });
      return json({ code: 'UNEXPECTED_SUBAGENT_DETAIL_FIXTURE_API' }, 501);
    });
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window);
      const nativeRaf = window.requestAnimationFrame.bind(window), nativeCancel = window.cancelAnimationFrame.bind(window);
      const probe = { requests: 0, callbacks: 0, cancelled: 0, pending: new Set() };
      // Observe actual IdleCharacter scheduling at the browser boundary, without replacing its animator.
      window.requestAnimationFrame = callback => {
        const character = new Error().stack?.includes('/src/components/common/IdleCharacter.vue');
        let id;
        id = nativeRaf(now => {
          if (character) { probe.pending.delete(id); probe.callbacks++; }
          callback(now);
        });
        if (character) { probe.requests++; probe.pending.add(id); }
        return id;
      };
      window.cancelAnimationFrame = id => {
        if (probe.pending.delete(id)) probe.cancelled++;
        nativeCancel(id);
      };
      const streams = new Map(), requests = [];
      window.__childTransport = { streams, requests, nativeRaf, probe, documentId: crypto.randomUUID(),
        emit(session, data, cursor) {
          const current = streams.get(`${session}:child-${session}`);
          if (!current?.size) throw new Error(`No active child stream for ${session}`);
          for (const connection of current) connection.send(data, cursor);
        },
      };
      window.fetch = async (input, init) => {
        if (new URL(String(input), location.href).pathname !== '/api/sessions/updates/subscribe') return originalFetch(input, init);
        const body = JSON.parse(init.body), key = `${body.session_id}:${body.agent_id}`;
        if (!['A:child-A', 'B:child-B'].includes(key)) throw new Error(`Unexpected child stream identity: ${key}`);
        requests.push(body);
        let connection;
        const remove = () => {
          if (!connection || connection.closed) return;
          connection.closed = true;
          streams.get(key)?.delete(connection);
          if (!streams.get(key)?.size) streams.delete(key);
        };
        return new Response(new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            connection = {
              closed: false,
              send: (data, cursor) => controller.enqueue(encoder.encode(
                `id: ${cursor}\nevent: update\ndata: ${JSON.stringify(data)}\n\n`,
              )),
            };
            if (!streams.has(key)) streams.set(key, new Set());
            streams.get(key).add(connection);
            controller.enqueue(encoder.encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
            init.signal?.addEventListener('abort', () => { if (!connection.closed) { remove(); controller.close(); } }, { once: true });
          },
          cancel: remove,
        }), { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
      };
    });
    const bootstrap = () => page.evaluate(async ({ directories, catalog }) => {
      await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/node_modules/element-plus/dist/index.css')]);
      const mainSource = await (await fetch('/src/main.ts')).text();
      const { createApp, h, shallowRef, computed, nextTick } = await import(mainSource.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)[1]);
      const { createPinia } = await import(mainSource.match(/from ["']([^"']*\/pinia\.js[^"']*)["']/)[1]);
      const { useWorkbenchPanels } = await import('/src/composables/useWorkbenchPanels.ts');
      const { useSubagents } = await import('/src/composables/useSubagents.ts');
      const { projectSubagentRows } = await import('/src/services/timeline/projection.ts');
      const { default: SubagentDockPanel } = await import('/src/components/chat/SubagentDockPanel.vue');
      const dockSource = await (await fetch('/src/components/chat/SubagentDockPanel.vue')).text();
      const { subagentsCache } = await import(dockSource.match(/from ["']([^"']*\/caches\/resources\.ts[^"']*)["']/)[1]);
      const { appStorage } = await import('/src/utils/appStorage.ts');
      const { setLocale } = await import('/src/composables/useLocale.ts');
      const { installElementPlus } = await import('/src/elementPlus.ts');
      const { i18n } = await import('/src/i18n/index.ts');
      const { vScan } = await import('/src/directives/scan.ts');
      const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
      const { setRenderPinia, setAppContext } = await import(rendererSource.match(/from ["']([^"']*vueRender\.ts[^"']*)["']/)[1]);
      appStorage.setItem('anywhere.auth.token', 'subagent-detail-fixture-token');
      setLocale('zh-CN');
      subagentsCache.set(catalog);
      const session = shallowRef('A'), directory = shallowRef(directories), mounted = shallowRef(true), generation = shallowRef(0);
      const scope = () => JSON.stringify(['child-focus-fixture', 'connection-fixture', 'product-fixture', session.value]);
      const modelUpdates = [], notifications = [];
      let workbench, api, app;
      const mount = () => {
        app = createApp({ setup() {
          workbench = useWorkbenchPanels(scope);
          const snapshot = computed(() => projectSubagentRows(directory.value[session.value]));
          api = useSubagents({ currentSessionId: () => session.value, snapshot, revealPanel: () => {}, notifyError: value => notifications.push(value) });
          if (!workbench.panels.value.length) workbench.open({ kind: 'subagents' });
          return () => {
            const panel = workbench.panels.value.find(item => item.kind === 'subagents');
            return mounted.value && panel ? h(SubagentDockPanel, {
              key: `${session.value}:${generation.value}`, sessionId: session.value, active: true,
              activeSubagents: api.activeSubagents.value, finishedSubagents: api.finishedSubagents.value,
              focus: panel.focus ?? null, stoppingIds: api.stoppingSubagentIds.value,
              'onUpdate:focus': target => { modelUpdates.push(target); workbench.focusSubagent(panel.id, target); },
              onStop: id => api.stopSubagent(id),
            }) : null;
          };
        } });
        const pinia = createPinia();
        app.use(pinia); app.use(i18n); app.directive('scan', vScan); installElementPlus(app);
        setRenderPinia(pinia); setAppContext(app._context); app.mount('#app');
      };
      mount();
      window.__childWorkbench = {
        async switchSession(value, rows) {
          if (rows) directory.value = { ...directory.value, [value]: rows };
          session.value = value;
          if (!workbench.panels.value.length) workbench.open({ kind: 'subagents' });
          await nextTick();
        },
        async setDirectory(rows) { directory.value = { ...directory.value, [session.value]: rows }; await nextTick(); },
        async remountDock() { mounted.value = false; await nextTick(); generation.value++; mounted.value = true; await nextTick(); },
        async remountPage() { app.unmount(); mount(); await nextTick(); },
        inspect() {
          return { session: session.value, scope: scope(), panels: workbench.panels.value,
            saved: JSON.parse(appStorage.getItem(`anywhere.workbench.v1.${scope()}`)), modelUpdates, notifications,
            active: api.activeSubagents.value, finished: api.finishedSubagents.value };
        },
        cleanup() { app.unmount(); setAppContext(null); setRenderPinia(null); },
      };
    }, { directories, catalog });
    await page.goto(fixtureUrl);
    await bootstrap();
    const step = (method, ...args) => page.evaluate(({ method, args }) => window.__childWorkbench[method](...args), { method, args });
    const inspect = () => step('inspect');
    const heading = page.locator('#app .sa-detail-heading');
    const avatar = heading.locator('.idle-character');
    const stopButton = page.locator('#app').getByRole('button', { name: /^(停止子智能体|子智能体未在运行)$/ });
    const waitState = state => page.waitForFunction(state => document.querySelector('#app .sa-detail-heading .idle-character')?.dataset.state === state, state);
    const assertMoving = async label => {
      await waitState('working');
      await avatar.scrollIntoViewIfNeeded();
      const initial = await avatar.evaluate(element => ({ svg: element.innerHTML, callbacks: window.__childTransport.probe.callbacks }));
      await page.waitForFunction(initial => {
        const element = document.querySelector('#app .sa-detail-heading .idle-character');
        return element?.innerHTML !== initial.svg && window.__childTransport.probe.callbacks > initial.callbacks;
      }, initial);
      assert.equal(await stopButton.isEnabled(), true, `${label}: running child grants stop`);
      assert.equal(await heading.getByText('等待处理', { exact: true }).count(), 0, `${label}: internal suspension is not a product wait`);
    };
    const assertStatic = async (state, label, stoppable = false) => {
      await waitState(state);
      const motion = await avatar.evaluate(async element => {
        const { probe, nativeRaf } = window.__childTransport;
        await new Promise(resolve => nativeRaf(resolve));
        const before = { svg: element.innerHTML, requests: probe.requests, callbacks: probe.callbacks };
        for (let frame = 0; frame < 8; frame++) await new Promise(resolve => nativeRaf(resolve));
        return { before, after: { svg: element.innerHTML, requests: probe.requests, callbacks: probe.callbacks },
          scheduled: probe.pending.size, runningAnimations: element.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running' || animation.pending).length };
      });
      assert.deepEqual(motion.after, motion.before, `${label}: SVG and real RAF activity stay stopped over rendered frames`);
      assert.equal(motion.scheduled, 0, `${label}: no character RAF remains scheduled`);
      assert.equal(motion.runningAnimations, 0, `${label}: no CSS/Web Animation is running`);
      assert.equal(await stopButton.isEnabled(), stoppable, `${label}: stop capability follows the child snapshot`);
    };
    let revision = 1;
    const emit = async (overrides, pending = []) => {
      snapshots.A = { ...snapshots.A, ...overrides, rev: ++revision };
      const { snapshot, observation_cursor: cursor } = opening('A', pending);
      await page.evaluate(({ snapshot, cursor }) => window.__childTransport.emit('A', { snapshot }, cursor), { snapshot, cursor });
    };
    const initialRead = page.waitForRequest(request => new URL(request.url()).pathname === '/api/sessions/timeline/read');
    await page.locator('#app').getByRole('button').filter({ hasText: 'A目录的旧任务' }).click();
    await initialRead;
    await page.waitForFunction(() => document.querySelector('#app .skeleton-timeline'));
    assert.equal(reads.length, 1, 'opening the actual dock starts exactly one child HTTP read');
    await assertStatic('idle', 'child HTTP loading with no agent');
    await heading.getByText('A目录的旧任务', { exact: true }).waitFor();
    const initialSelection = await inspect();
    assert.deepEqual(initialSelection.saved.panels[0].focus, { childAgentId: 'child-A', toolCallId: 'call-A' });
    assert.deepEqual(initialSelection.modelUpdates, [{ childAgentId: 'child-A', toolCallId: 'call-A' }], 'the real running row emits only the two-field target model');
    holdInitialRead = false;
    releaseInitialRead();
    await heading.getByText('A child HTTP运行标题', { exact: true }).waitFor();
    await assertMoving('initial child HTTP snapshot');
    await page.waitForFunction(() => window.__childTransport.streams.get('A:child-A')?.size === 1);
    const { looks, cssColor } = await avatarExpectations(page);
    // The directory names the child by its resource key (`product/researcher`); the avatar is hashed from the matched definition's own name.
    assert.equal(await avatar.getAttribute('data-shape'), looks.researcher.shape, 'the focused child resolves its `researcher` definition');
    await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/subagents/stop'), stopButton.click()]);
    await page.waitForFunction(() => {
      const button = document.querySelector('#app button[aria-label="停止子智能体"]');
      return button && !button.disabled;
    });
    assert.deepEqual(stops, [{ session_id: 'A', agent_id: 'child-A' }], 'real stop action retains session/child ownership');
    await emit({ suspended: true, last_title: 'child内部挂起标题' });
    await heading.getByText('child内部挂起标题', { exact: true }).waitFor();
    await assertMoving('internal suspend without product pending');
    const pending = agentId => ({ block_id: `approval-${agentId || 'unowned'}`, kind: 'approval', call_id: 'approval-call', run_id: 'child-run', agent_id: agentId, deadline: null, request: null });
    await emit({}, [pending('other-child')]);
    await assertMoving('another child owns the pending item');
    await emit({}, [pending('child-A')]);
    await assertStatic('waiting', 'product pending belongs to the current child', true);
    await heading.getByText('等待处理', { exact: true }).waitFor();
    await emit({ suspended: true }, []);
    await assertMoving('cleared product pending resumes the internally suspended child');
    for (const [outcome, state] of [['completed', 'finished'], ['failed', 'failed'], ['interrupted', 'sleeping']]) {
      await emit({ status: 'idle', run_id: null, last_outcome: outcome, suspended: false, last_title: `child SSE ${outcome}标题` });
      await heading.getByText(`child SSE ${outcome}标题`, { exact: true }).waitFor();
      await assertStatic(state, `idle/${outcome} from child SSE`);
      assert.equal(await heading.getByText('等待处理', { exact: true }).count(), 0);
      assert.equal((await inspect()).active[0].state, 'running', 'parent directory deliberately remains stale and running');
    }
    console.log('PASS child detail runtime: real HTTP loading, child SSE completion/failure/interruption, independent title/stop/pending, internal suspend and real RAF cessation');

    snapshots.A = { ...snapshots.A, status: 'idle', last_outcome: 'completed', rev: ++revision, last_title: 'A重新读取的完成标题' };
    directories.A = [directoryRow('A', { name: 'product/canonical-researcher', label: '当前目录研究员', status: 'idle', run_id: null,
      last_title: 'A当前目录的完成任务', last_outcome: 'completed', awaits_product: false, finished_at: 1794531660 })];
    const panelId = (await inspect()).panels[0].id;
    await step('switchSession', 'B');
    assert.equal(await heading.count(), 0, 'fresh B scope starts on its own list');
    assert.equal((await inspect()).panels[0].focus, undefined);
    assert.equal(await page.locator('#app').getByText('当前目录研究员', { exact: true }).count(), 0);
    await page.locator('#app').getByRole('button').filter({ hasText: 'B目录的旧任务' }).click();
    await heading.getByText('B child HTTP完成标题', { exact: true }).waitFor();
    await assertStatic('finished', 'B child HTTP completed despite its active directory row');
    assert.deepEqual((await inspect()).saved.panels[0].focus, { childAgentId: 'child-B', toolCallId: 'call-B' });
    await step('switchSession', 'A', []);
    await heading.getByText('A重新读取的完成标题', { exact: true }).waitFor();
    assert.equal(await avatar.count(), 0, 'unresolved directory identity never renders a default or old avatar');
    const placeholder = heading.locator('.sa-detail-avatar-placeholder');
    const placeholderMotion = await placeholder.evaluate(async element => {
      const { nativeRaf, probe } = window.__childTransport;
      const before = { markup: element.outerHTML, callbacks: probe.callbacks, requests: probe.requests };
      for (let frame = 0; frame < 8; frame++) await new Promise(resolve => nativeRaf(resolve));
      const bounds = element.getBoundingClientRect();
      return { before, after: { markup: element.outerHTML, callbacks: probe.callbacks, requests: probe.requests },
        width: bounds.width, height: bounds.height, svg: element.querySelectorAll('svg').length,
        scheduled: probe.pending.size, animations: element.getAnimations({ subtree: true }).length };
    });
    assert.deepEqual(placeholderMotion.after, placeholderMotion.before, 'unknown directory placeholder has no animation or RAF work');
    assert.equal(placeholderMotion.width, 28);
    assert.equal(placeholderMotion.height, 28);
    assert.equal(placeholderMotion.svg, 0);
    assert.equal(placeholderMotion.scheduled, 0);
    assert.equal(placeholderMotion.animations, 0);
    assert.equal(await stopButton.isEnabled(), false, 'child HTTP completed remains non-stoppable before its directory arrives');
    const readsBeforeDirectory = reads.length;
    await step('setDirectory', directories.A);
    const assertRestored = async label => {
      await heading.getByText('当前目录研究员', { exact: true }).waitFor();
      await heading.getByText('A重新读取的完成标题', { exact: true }).waitFor();
      assert.equal(await avatar.getAttribute('data-shape'), looks['canonical-researcher'].shape, `${label}: current canonical definition beats the old and same-label decoy`);
      assert.equal(await avatar.evaluate(element => getComputedStyle(element).color), cssColor[looks['canonical-researcher'].color], `${label}: the colour too, so it is not the same-shaped reviewer`);
      await assertStatic('finished', label);
      const state = await inspect();
      assert.equal(state.panels[0].id, panelId);
      assert.equal(state.active.length, 0);
      assert.equal(state.finished[0].agentName, 'product/canonical-researcher');
      assert.deepEqual(state.saved.panels[0].focus, { childAgentId: 'child-A', toolCallId: 'call-A' });
      assert.deepEqual(state.panels[0].focus, state.saved.panels[0].focus, 'live and persisted focus contain only the locator');
      assert.doesNotMatch(JSON.stringify(state.saved), /agentName|agentLabel|lastOutcome|awaitsProduct|原目录研究员|目录的旧任务|重新读取的完成标题/);
    };
    await assertRestored('A→B→A resolves fresh finished directory and HTTP snapshot');
    assert.equal(reads.length, readsBeforeDirectory, 'directory refresh updates the selected detail without remounting its real child timeline');
    await step('remountDock');
    await assertRestored('dock component remount restores locator');
    await step('remountPage');
    await assertRestored('parent Vue app remount restores locator');
    const documentId = await page.evaluate(() => window.__childTransport.documentId);
    await page.reload();
    await bootstrap();
    assert.notEqual(await page.evaluate(() => window.__childTransport.documentId), documentId, 'reload creates a new JS realm, so workbench memory cannot mask Storage restoration');
    await assertRestored('full document reload restores the lightweight locator');
    await page.getByRole('button', { name: '返回到子代理列表', exact: true }).click();
    await page.locator('#app .sa-list-view').waitFor();
    assert.equal(await heading.count(), 0);
    let state = await inspect();
    assert.equal(state.saved.panels[0].focus, undefined, 'return-to-list clears durable detail selection');
    assert.ok(state.modelUpdates.some(target => target === null), 'back emits the controlled null model update');
    for (const target of state.modelUpdates.filter(Boolean)) assert.deepEqual(Object.keys(target).sort(), ['childAgentId', 'toolCallId']);
    const readsAfterBack = reads.length;
    await step('remountDock');
    await step('remountPage');
    await page.reload();
    await bootstrap();
    await page.locator('#app .sa-list-view').waitFor();
    assert.equal(await heading.count(), 0, 'component, parent and document remounts retain list selection');
    state = await inspect();
    assert.equal(state.saved.panels[0].focus, undefined);
    assert.equal(reads.length, readsAfterBack, 'restoring the list never reopens a child HTTP read');
    assert.equal(await page.evaluate(() => window.__childTransport.streams.size), 0, 'list restoration has no child stream');
    assert.deepEqual(state.notifications, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, [], 'all API and external I/O is intercepted and fixture-owned');
    assert.ok(reads.some(body => body.session_id === 'B' && body.agent_id === 'child-B'));
    await page.evaluate(() => window.__childWorkbench.cleanup());
    console.log('PASS child detail locator: controlled list/detail updates, A→B→A canonical identity, completed child HTTP, component/parent/document restoration and persistent return-to-list');
  } finally {
    holdInitialRead = false;
    releaseInitialRead();
    await closeFixturePage(page);
    await context.close();
  }
}
