// Exercise real HomeView / ChatView sends; intercept all API calls, never invoke a model.
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { installObservationFixture, observationOpening } from './fixtures/sessionObservation.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";

const model = {
  id: "permission-model", model: "fixture-model", provider_id: "fixture-provider",
  provider_type: "openai", provider_enabled: 1, enabled: 1, api_format: "responses",
  thinking_options: [{ value: "off", label: "不思考" }, { value: "low", label: "轻" }, { value: "high", label: "深" }], input_types: ["text"],
  capabilities: { tool_calling: true, structured_output: false, reasoning: false },
};
const models = [model, { ...model, id: "second-model", model: "second-fixture" }, { ...model, id: "same-name-other-record" }];
export async function exerciseModelWorkspace(browser, origin) {
  const preset = "workspace_default";
    const page = await browser.newPage({locale: "zh-CN"});
    page.setDefaultTimeout(10000);
    const calls = [], errors = [], unexpected = [], accepted = new Set();

    const createIds=new Map([["seed", "permission-workspace_default"]]);
    const sid = `permission-${preset}`;
    const agentId = "agent_default@fixture-current-user";
    const run = {
      item_id: 'history-run', kind: 'run', agent_id: agentId, run_id: 'history-run',
      rev: 9, seq: 2, idx: 0, outcome: 'completed', started_at: 2, ended_at: 9,
      rewind_checkpoint_id: 'cp-0', fork_checkpoint_id: 'cp-9',
      trigger_entry_key: 'history-input', trigger: { kind: 'user_message', request_id: 'history-input' },
    };
    const items = [
      { item_id: 'history-input', kind: 'input', agent_id: agentId, run_id: run.run_id,
        rev: 3, seq: 3, idx: 0, received_at: 1, request_id: 'history-input',
        input: { kind: 'message', text: 'MODEL WORKSPACE HISTORY', attachments: [] } },
      { item_id: 'history-answer', kind: 'assistant_message', agent_id: agentId, run_id: run.run_id,
        rev: 8, seq: 8, idx: 0, text: 'HISTORY ANSWER' },
    ];
    const observedAgent = id => ({
      rev: 9,
      model: { id: id === 'B' ? 'second-model' : model.id, name: id === 'B' ? 'second-fixture' : model.model, provider: 'openai-responses', thinking_level: id === 'B' ? 'low' : 'high' },
      permission: { preset, presence: 'attended', attitude: 'cautious' },
      workspace: { id: 'local', cwd: '/fixture', list: [{ id: 'local', cwd: '/fixture', device: 'local' }, { id: 'B', cwd: '/work/B', device: 'local' }, { id: 'C', cwd: '/work/C', device: 'local' }] },
    });
    page.on("pageerror", error => errors.push(error.message));
    await installObservationFixture(page, [sid, 'B'].map(id => ({
      ...observationOpening(id, agentId, { agent: observedAgent(id), items: id === sid ? [run, ...items] : [] }),
      ...(id === sid ? { complete_run_ids: [run.run_id] } : {}),
    })));
    await page.addInitScript(({ preset, model }) => {
      localStorage.setItem("anywhere.selection.modelId", model.id);
      localStorage.setItem("anywhere.selection.thinking", "off");
      localStorage.setItem("anywhere.selection.permission", preset);
    }, { preset, model });
    await page.route("**/api/**", async route => {
      const request = route.request(), url = new URL(request.url());
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const body = request.method() === "GET" ? null : request.postDataJSON();
      calls.push({ path: url.pathname, body, query: Object.fromEntries(url.searchParams) });
      const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
      if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "fixture-current-user", username: "fixture-current-user", displayName: "fixture-current-user" } });
      if (url.pathname === "/api/engine-connections") return json({ connections: [{ connection_id: "permission-fixture", owner_user_id: "fixture-current-user", name: "Permission fixture", kind: "builtin_local", endpoint: "http://127.0.0.1:65530", deployment_id: "permission-deployment", product_id: "permission-product", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: true, created_at: "", updated_at: "" }] });
      if (url.pathname === "/api/sessions/create") {
        if(!createIds.has(body.request_id))createIds.set(body.request_id,createIds.size ? `new-${createIds.size+1}` : sid);
        return json({id:createIds.get(body.request_id), binding_state: "bound", connection_id: "permission-fixture", deployment_id: "permission-deployment", product_id: "permission-product", engine_session_id: createIds.get(body.request_id)});
      }
      if (url.pathname === "/api/git/status") return json({state:"repo", repo_root:url.searchParams.get("path"),path:url.searchParams.get("path"),device_id:url.searchParams.get("device_id"),branch:url.searchParams.get("path") === "/fixture" ? "actual-A" : "pending-B",commit:"fixture",detached:false,upstream:"",ahead:0,behind:0,changed:0,reason:""});
      if (url.pathname === "/api/files/get") {
        return route.fulfill({ contentType:"image/png", body:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=", "base64") });
      }
      if (url.pathname === "/api/sessions/chat") {
        assert.ok(body.request_id); const duplicate = accepted.has(body.request_id); accepted.add(body.request_id);
        if (body.permission?.mode !== undefined) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "permission 不支持字段 mode", code: "INVALID_CONFIG" }) });
        return json({ status: duplicate ? "already_delivered" : "delivered" });
      }
      if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, [...createIds.values(),"B"].map(id=>({ id, binding_state: "bound", connection_id: "permission-fixture", deployment_id: "permission-deployment", product_id: "permission-product", engine_session_id: id, agent_id: agentId, title: id === "B" ? "B-session" : "权限回归", group_name: null, project_path: "/fixture", project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "" })));
      if (url.pathname === "/api/sessions/status") return json({ items: [...createIds.values(),"B"].map(id => idleSessionStatus({ id, agent_id: agentId })), server_time: new Date().toISOString() });
      if (url.pathname === "/api/sessions/timeline/read") {
        if (body.session_id === sid && body.agent_id === agentId && body.run_id === run.run_id) return json({ run, items });
        if ([...createIds.values(), 'B'].includes(body.session_id) && body.agent_id === agentId
          && body.run_id === undefined && body.before === undefined) {
          return json(observationOpening(body.session_id, agentId, { agent: observedAgent(body.session_id) }));
        }
      }
      if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
      if (url.pathname === "/api/models/available" || url.pathname === "/api/models") return json({ items: models });
      if (url.pathname === "/api/models/model-policy") return json([]);
      if (url.pathname === "/api/permission/presets") return json({ presets: [] });
      if (url.pathname === "/api/devices") return json({ items: [
        { device_id: "local", name: "本机", type: "local", enabled: true, config: { root_path: "/fixture" } },
        { device_id: "remote", name: "远端夹具", type: "http", enabled: true, config: { root_path: "/work" } },
      ], default_device_id: "local" });
      if (url.pathname === "/api/devices/status") return json(createDeviceStatusFixture([
        { device_id: "local", type: "local", root_path: "/fixture", capabilities: {} },
        { device_id: "remote", type: "http", online: true, root_path: "/work", capabilities: {} },
      ]));
      if (request.method() === 'POST' && url.pathname === '/api/sessions/processes') {
        assert.ok([...createIds.values(), 'B'].includes(body.session_id));
        return json({ session_id: body.session_id, processes: [] });
      }
      if (request.method() === 'GET' && url.pathname === '/api/terminals/list') {
        assert.ok([...createIds.values(), 'B'].includes(url.searchParams.get('session_id')));
        return json({ terminals: [] });
      }
      if (request.method() === 'POST' && url.pathname === '/api/files/list') {
        assert.ok([
          ['local', '/fixture'], ['local', '/work/B'], ['local', '/work/C'],
          ['remote', '/work/B'], ['remote', '/tool/actual'],
        ].some(([device, path]) => body.deviceId === device && body.path === path), `file reads must use a fixture-declared device/directory: ${JSON.stringify({ deviceId: body.deviceId, path: body.path })}`);
        return json({ deviceId: body.deviceId, path: body.path, entries: [] });
      }
      if (url.pathname === "/api/settings") return json({});
      if (["/api/projects", "/api/providers", "/api/tools", "/api/skills"].includes(url.pathname)) return json({ items: [] });
      unexpected.push({ method: request.method(), pathname: url.pathname });
      return route.fulfill({ status: 501, json: { code: 'UNEXPECTED_FIXTURE_API' } });
    });

    try {
      await page.goto(`${origin}/#/chat/${sid}`);
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      const bottom=page.locator('.input-area');
      const editor=bottom.locator('.cm-content[contenteditable=true]');
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).waitFor();
      await page.reload();
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).waitFor();
      await bottom.locator('.thinking-badge[title="思考强度：高"]').waitFor();
      await page.evaluate(async()=>{const locale=await import('/src/composables/useLocale.ts');locale.setLocale('en')});
      await bottom.locator('.thinking-badge').filter({hasText:'High'}).waitFor();
      await page.evaluate(async()=>{const locale=await import('/src/composables/useLocale.ts');locale.setLocale('zh-CN')});
      await bottom.locator('.thinking-badge[title="思考强度：高"]').waitFor();
      await page.goto(`${origin}/#/`);
      await page.locator('.home-view .cm-content[contenteditable=true]').waitFor();
      await page.goto(`${origin}/#/chat/${sid}`);
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      await bottom.locator('.thinking-badge[title="思考强度：高"]').waitFor();
      await page.evaluate(()=>{
        window.__store=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app');
      });
      const send=async(content)=>{
        await editor.fill(content);
        await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/sessions/chat')&&r.request().postDataJSON().content===content),bottom.getByRole('button',{name:'发送 (Enter)',exact:true}).click()]);
        return calls.filter(c=>c.path==='/api/sessions/chat').at(-1).body;
      };
      const setModelIdentity = id => page.evaluate(({ sid, id, model }) => {
        window.__observationFixture.agent(sid, { model: { ...model, id } });
      }, { sid, id, model: observedAgent(sid).model });
      // 普通服务器回显随空草稿暂存，不能被标成用户手选挡住新身份。
      await page.evaluate(()=>window.__store.selectSession('B'));
      await page.waitForURL('**/#/chat/B');
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      await page.evaluate(({sid})=>window.__store.selectSession(sid),{sid});
      await page.waitForURL(`**/#/chat/${sid}`);
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      await bottom.locator('.thinking-badge[title="思考强度：高"]').waitFor();
      await setModelIdentity('second-model');
      await bottom.getByRole('button',{name:'选择模型：second-fixture',exact:true}).waitFor();
      await setModelIdentity(model.id);
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).waitFor();
      await setModelIdentity(null);
      await bottom.getByRole('button',{name:'选择模型：选择模型',exact:true}).waitFor();
      await setModelIdentity('deleted-model');
      await bottom.getByRole('button',{name:'选择模型：deleted-model·不存在',exact:true}).waitFor();
      await setModelIdentity('same-name-other-record');
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).waitFor();
      const duplicateName = await send('SAME-NAME-DECLARED-ID');
      assert.equal(duplicateName.model_id, 'same-name-other-record');
      await setModelIdentity(model.id);
      const emit = (sessionId, requestId, workspace) => page.evaluate(({ sessionId, requestId, workspace, permission }) => {
        window.__observationFixture.agent(sessionId, { config_request_id: requestId, workspace, permission });
      }, { sessionId, requestId, workspace, permission: observedAgent(sessionId).permission });
      const spaces=[{id:'local',device:'local',cwd:'/fixture'},{id:'B',device:'remote',cwd:'/work/B'}];
      const initialWorkspace={id:'local',cwd:'/fixture',list:spaces};
      const first=await send('CONFIRM-A-MODEL');
      assert.equal(first.model_id,'permission-model');
      await emit(sid,first.request_id,initialWorkspace);
      await page.waitForFunction(()=>window.__store.appliedModelId==='permission-model');
      // A pending send acknowledges each field independently. A later unsent thinking
      // choice must not keep the already-sent permission pinned after withdrawal.
      await bottom.locator('.permission-trigger').click();
      await page.getByRole('option').filter({has: page.getByText('完全访问', { exact: true })}).click();
      const fieldSend = await send('FIELD-ACK-PERMISSION');
      assert.equal(fieldSend.permission.preset, 'full_access');
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).click();
      await page.getByRole('button',{name:'低',exact:true}).click();
      await page.keyboard.press('Escape');
      const echoPending = (requestId, permission, modelId = 'permission-model', thinking = 'high') =>
        page.evaluate(({ sid, pending }) => window.__observationFixture.agent(sid, { pending_config: pending }), {
          sid,
          pending: requestId ? {
            request_id: requestId,
            model: { ...observedAgent(sid).model, id: modelId, name: modelId === model.id ? model.model : 'second-fixture', thinking_level: thinking },
            permission: { ...observedAgent(sid).permission, preset: permission },
            workspace: initialWorkspace, context: null,
          } : null,
        });
      await echoPending(fieldSend.request_id,'full_access');
      await bottom.locator('.permission-trigger').filter({hasText:'完全访问'}).waitFor();
      await bottom.locator('.thinking-badge[title="思考强度：低"]').waitFor();
      await echoPending(null);
      await bottom.locator('.permission-trigger').filter({hasText:'默认'}).waitFor();
      await bottom.locator('.thinking-badge[title="思考强度：低"]').waitFor();
      const afterWithdrawal = await send('FIELD-ACK-AFTER-WITHDRAWAL');
      assert.equal(afterWithdrawal.permission.preset, 'workspace_default');
      assert.equal(afterWithdrawal.thinking, 'low', 'new unsent thinking survives permission acknowledgement and withdrawal');
      await emit(sid,afterWithdrawal.request_id,initialWorkspace);
      // The inverse case: a later permission choice must not keep the sent model pinned.
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).click();
      await page.getByRole('dialog',{name:'选择模型',exact:true}).getByRole('button',{name:/^选择模型/}).click();
      await page.getByRole('option').filter({hasText:'second-fixture'}).click();
      await page.keyboard.press('Escape');
      const modelSend = await send('FIELD-ACK-MODEL');
      assert.equal(modelSend.model_id, 'second-model');
      await bottom.locator('.permission-trigger').click();
      await page.getByRole('option').filter({has: page.getByText('完全访问', { exact: true })}).click();
      await echoPending(modelSend.request_id,'workspace_default','second-model','high');
      await bottom.getByRole('button',{name:'选择模型：second-fixture',exact:true}).waitFor();
      await echoPending(null);
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).waitFor();
      await bottom.locator('.permission-trigger').filter({hasText:'完全访问'}).waitFor();
      const modelAfterWithdrawal = await send('FIELD-ACK-MODEL-WITHDRAWN');
      assert.equal(modelAfterWithdrawal.model_id,'permission-model');
      assert.equal(modelAfterWithdrawal.permission.preset,'full_access','new unsent permission survives model acknowledgement and withdrawal');
      await emit(sid,modelAfterWithdrawal.request_id,initialWorkspace);
      await page.getByRole('group',{name:'用户消息',exact:true}).hover();
      await page.getByRole('button',{name:'编辑并重发',exact:true}).click();
      const inline=page.locator('.user-msg-edit-composer');
      await inline.getByRole('button',{name:'取消编辑',exact:true}).waitFor();
      async function assertRetiredWorkspaceControls() {
        for (const composer of [bottom, inline]) {
          assert.equal(await composer.getByRole('button',{name:/^切换当前目录：/}).count(),0);
          assert.equal(await composer.getByRole('button',{name:/^Git /}).count(),0);
          assert.equal(await composer.locator('.device-workspace-bar, .git-chip').count(),0);
        }
      }
      await assertRetiredWorkspaceControls();
      const gitBefore=calls.filter(c=>c.path==='/api/git/status').length;
      // Engine declarations still update the real workspace for consumers of execution context.
      const changed={id:'B',cwd:'/tool/actual',list:spaces};
      await emit(sid,'tool-change',changed);
      await page.waitForFunction(()=>window.__store.currentWorkspace==='/tool/actual' && window.__store.currentDeviceId==='remote');
      await assertRetiredWorkspaceControls();
      assert.equal(calls.filter(c=>c.path==='/api/git/status').length,gitBefore);
      await emit(sid,'unknown-location',{id:'local',cwd:'/unknown',list:[{id:'local',cwd:'/unknown'}]});
      await page.waitForFunction(()=>!window.__store.currentWorkspace && !window.__store.currentWorkspaceId);
      await assertRetiredWorkspaceControls();
      assert.equal(calls.filter(c=>c.path==='/api/git/status').length,gitBefore);
      assert.equal(calls.filter(c=>c.path.startsWith('/api/files/') && c.body?.path==='/unknown').length,0,'missing workspace device must not issue a guessed file read');
      await inline.getByRole('button',{name:'取消编辑',exact:true}).click();
      await emit(sid,'restored-location',initialWorkspace);
      await page.waitForFunction(()=>window.__store.currentWorkspace==='/fixture');
      const pending=await send('PENDING-A-MODEL');
      await emit(sid,pending.request_id,changed);
      await page.waitForFunction(()=>window.__store.currentWorkspace==='/tool/actual');
      await emit(sid,'unknown-after-confirm',{id:'local',cwd:'/unknown',list:[{id:'local',cwd:'/unknown'}]});
      await page.waitForFunction(()=>!window.__store.currentWorkspace && !window.__store.currentWorkspaceId);
      assert.equal(calls.filter(c=>c.path==='/api/git/status').length,gitBefore);
      assert.equal(calls.filter(c=>c.path.startsWith('/api/files/') && c.body?.path==='/unknown').length,0,'confirmed unknown workspace must not reuse the previous device for file reads');
      await page.evaluate(()=>window.__store.selectSession('B'));
      await page.waitForURL('**/#/chat/B');
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      await bottom.getByRole('button',{name:'选择模型：second-fixture',exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>window.__store.appliedModelId),'');
      await emit(sid,pending.request_id,initialWorkspace);
      assert.equal(await page.evaluate(({sid})=>window.__store.confirmAppliedModel(sid,'permission-model'),{sid}),false,'late confirmation cannot belong to B');
      const second=await send('B-MUST-USE-OWN-MODEL');
      assert.equal(second.session_id,'B');assert.equal(second.model_id,'second-model');
      // A live model declaration cannot overwrite a user's unsent B selection.
      await bottom.getByRole('button',{name:'选择模型：second-fixture',exact:true}).click();
      await page.getByRole('dialog',{name:'选择模型',exact:true}).getByRole('button',{name:/^选择模型/}).click();
      await page.getByRole('option').filter({hasText:'fixture-model'}).filter({hasNotText:'second-fixture'}).first().click();
      await page.getByRole('button',{name:'高',exact:true}).click();
      await page.keyboard.press('Escape');
      await bottom.locator('.thinking-badge[title="思考强度：高"]').waitFor();
      await emit('B','unrelated-engine-frame',initialWorkspace);
      await editor.fill('UNSENT MODEL CHOICE');
      await page.evaluate(({sid})=>window.__store.selectSession(sid),{sid});
      await page.waitForURL(`**/#/chat/${sid}`);
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      await page.evaluate(()=>window.__store.selectSession('B'));
      await page.waitForURL('**/#/chat/B');
      await page.getByText("正在载入会话…",{exact:true}).waitFor({state:"hidden"});
      await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).waitFor();
      assert.equal(await editor.innerText(), 'UNSENT MODEL CHOICE');
      await bottom.locator('.thinking-badge[title="思考强度：高"]').waitFor();
      const chosen=await send('B-EXPLICIT-LOCAL-CHOICE');assert.equal(chosen.model_id,'permission-model');assert.equal(chosen.thinking,'high');
      assert.deepEqual(errors,[]);
    } finally { await closeFixturePage(page); }
    assert.deepEqual(unexpected, [], 'all page-level API requests must match the fixture contract');
    assert.equal(calls.filter(c=>c.path.startsWith('/api/files/') && (c.body?.path==='/unknown' || c.body?.paths?.includes('/unknown'))).length,0,'no delayed file request may guess a device for the unknown workspace');
    assert.equal(calls.filter(c=>c.path==='/api/git/status' && c.query.path==='/unknown').length,0,'the unknown workspace must not issue a Git read');
    console.log('PASS real ChatView session-owned confirmed models, B send payload and late A acknowledgement isolation; bottom/inline directory and Git controls are retired, engine context still updates, and unknown locations never issue guessed requests; page API ledger=0');
    await exerciseGitPolling(browser, origin);
}

async function exerciseGitPolling(browser, origin) {
  const page = await browser.newPage({locale: "zh-CN"});
  page.setDefaultTimeout(3000);
  const requests = [], errors = [];
  let branch = 'initial', gate = null, failure = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.route('**/git-poll-fixture', route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="fixture"></div></body></html>' }));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    assert.equal(url.pathname, '/api/git/status');
    const path = url.searchParams.get('path'), device = url.searchParams.get('device_id');
    requests.push({ device, path });
    const capturedBranch = branch;
    if (gate) { const held = gate; gate = null; held.started(); await held.promise; }
    if (failure) { failure = false; return route.fulfill({ status: 503, body: '{}' }); }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      state:'repo',device_id:device,path,repo_root:path,branch:capturedBranch,commit:'fixture',
      detached:false,upstream:'',ahead:0,behind:0,changed:0,reason:'',
    }) });
  });
  try {
    await page.goto(`${origin}/git-poll-fixture`);
    await page.evaluate(async () => {
      const { createApp, h, reactive, ref, toRefs } = await import('/node_modules/.vite/deps/vue.js');
      const { useWorkspaceGit } = await import('/src/composables/useWorkspaceGit.ts');
      const props = reactive({ deviceId:'local',path:'/work/A',enabled:true });
      const show = ref(true);
      const probe = { setup() {
        const { status } = useWorkspaceGit(toRefs(props));
        return () => h('output', status.value?.branch ?? '');
      } };
      createApp({ render: () => show.value ? h(probe) : null }).mount('#fixture');
      window.__gitProps = props; window.__gitShow = show;
      window.__gitVisible = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable:true, get:()=>window.__gitVisible });
    });
    const badge = name => page.getByText(name, { exact: true });
    const tick = async () => { await page.clock.runFor(5000); };
    await badge('initial').waitFor();
    branch = 'polled';
    const refresh = page.waitForResponse(r => r.url().includes('/api/git/status'));
    await tick(); await refresh;
    await badge('polled').waitFor();
    // Slow polls do not overlap; switching still queries the new device immediately.
    let release, started;
    const seen = new Promise(resolve => { started = resolve; });
    gate = { started, promise:new Promise(resolve => { release = resolve; }) };
    branch = 'stale'; await tick(); await seen;
    const during = requests.length;
    await tick(); await tick();
    assert.equal(requests.length, during, 'no overlapping interval requests');
    branch = 'remote';
    await page.evaluate(() => { window.__gitProps.deviceId='remote';window.__gitProps.path='/work/B'; });
    await badge('remote').waitFor();
    const old = page.waitForResponse(r => r.url().includes('/api/git/status') && new URL(r.url()).searchParams.get('path')==='/work/A');
    release(); await (await old).finished(); await page.waitForLoadState('networkidle');
    assert.equal(await badge('stale').count(), 0, 'old response cannot replace new workspace');
    await page.evaluate(() => { window.__gitVisible='hidden'; });
    const hidden = requests.length;
    await tick(); await tick();
    assert.equal(requests.length, hidden, 'hidden page pauses polling');
    await page.evaluate(() => { window.__gitVisible='visible';document.dispatchEvent(new Event('visibilitychange')); });
    await badge('remote').waitFor(); await page.waitForLoadState('networkidle');
    // A transient failure keeps the last fact; the following poll retries.
    failure = true;
    const failed = page.waitForResponse(r => r.url().includes('/api/git/status') && r.status()===503);
    await tick(); await failed;
    await badge('remote').waitFor();
    branch = 'recovered'; await tick(); await badge('recovered').waitFor();
    await page.evaluate(() => { window.__gitProps.enabled=false; });
    const disabled = requests.length;
    await tick();
    assert.equal(requests.length, disabled, 'disabled binding does not poll');
    await badge('recovered').waitFor();
    await page.evaluate(() => { window.__gitProps.enabled=true;window.__gitProps.path=''; });
    await badge('recovered').waitFor({ state: 'hidden' });
    await tick();
    assert.equal(requests.length, disabled, 'unknown path does not poll');
    await page.evaluate(() => { window.__gitProps.path='/work/B'; });
    await badge('recovered').waitFor();
    await page.evaluate(() => { window.__gitShow.value=false; });
    await badge('recovered').waitFor({state:'hidden'});
    const unmounted = requests.length;
    await tick(); assert.equal(requests.length, unmounted, 'unmount stops polling');
    assert.deepEqual(errors, []);
    console.log('PASS Git polling: 5-second updates, no overlapping polls, immediate cross-device refresh, stale response isolation, hidden/unknown/disabled/unmount pause, failure recovery');
  } finally { await closeFixturePage(page); }
}
