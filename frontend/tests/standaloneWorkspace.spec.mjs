import { test } from "@playwright/test";
// Real HomeView/ChatView with product-authorized device and session metadata fixtures only.
import assert from 'node:assert/strict';
import { createEngineConnectionFixture } from './fixtures/engineContext.mjs';
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { closeFixturePage } from './fixtures/browserPage.mjs';
import { installObservationFixture, observationOpening, waitForObservationSubscription } from './fixtures/sessionObservation.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
const unavailableMessage = '无法连接引擎，请检查网络和地址后重试。';
const model = { id: 'workspace-model', model: 'workspace-fixture', provider_id: 'fixture-provider', provider_type: 'openai', provider_enabled: 1,
  enabled: 1, api_format: 'chat', thinking_options: [{ value: 'off', label: '不思考' }], input_types: ['text'],
  capabilities: { tool_calling: true, structured_output: false, reasoning: false } };
test.use({"locale":"zh-CN","viewport":{"width":1280,"height":850}});

// Two independent iterations; each used to open its own context and page, which is one Playwright test each.
for (const kind of ['builtin_local', 'manual_remote']) {
  test(`standaloneWorkspace: ${kind}`, async ({ page, context }) => {
    const origin = test.info().project.use.baseURL;
      page.setDefaultTimeout(10000);
      const connection = { ...createEngineConnectionFixture('workspace-owner'), kind };
      const errors = [], unexpected = [], creates = [], chats = [], fileLists = [], searches = [], sessions = new Map();
      const catalog = [
        { device_id: 'disabled', name: '禁用设备', type: 'http', enabled: false },
        { device_id: 'local', name: '本机', type: 'local', enabled: true },
        { device_id: 'offline', name: '离线设备', type: 'http', enabled: true },
        { device_id: 'remote-a', name: '开发机 A', type: 'http', enabled: true },
        { device_id: 'remote-b', name: '开发机 B', type: 'http', enabled: true },
      ].map(device => ({ id: device.device_id, headers_configured: false, sandbox_enabled: false, config: {}, created_at: '', updated_at: '', ...device }));
      let devices = [...catalog], remoteBOnline = true, failCreate = true, createGate = null;
      let firstInput = null;
      const agent = { rev: 1, status: 'idle', run_id: null, last_title: null, last_outcome: null, suspended: false, step: 0, stage: null,
        tool_sources: [], config_request_id: null, model: { id: model.id, name: model.model, provider: 'openai-chat', thinking_level: 'off' },
        permission: { name: null, preset: 'workspace_default', presence: 'attended', attitude: 'cautious' }, workspace: null, context_usage: null, last_call: null };
      const projects = [{ id: 'project-remote', title: '远端项目', owner_user_id: 'workspace-owner', sort_order: 0, created_at: '', updated_at: '',
        workspaces: [{ id: 'project-space', project_id: 'project-remote', device_id: 'remote-a', path: '/project/remote', name: '项目目录', sort_order: 0, created_at: '', updated_at: '' }] }];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(({ model, connection }) => {
        localStorage.setItem('anywhere.selection.modelId', model.id);
        localStorage.setItem('anywhere.selection.thinking', 'off');
        localStorage.setItem('anywhere.selection.permission', 'workspace_default');
        // Stale stored device/project choices must not replace the current engine's first compatible device.
        localStorage.setItem('anywhere.selection.deviceId', 'remote-b');
        const nativeFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          if (String(input).endsWith('/api/engine-connections/device-host/selection')) {
            const claim = JSON.parse(init.body);
            if (connection.kind !== 'manual_remote' || claim.connection_id !== connection.connection_id
              || !claim.window_id || !claim.selection_revision || init.method !== 'POST') throw new Error('Unexpected device host selection fixture request');
            return new Response(new ReadableStream({ start(controller) {
              controller.enqueue(new TextEncoder().encode('{"state":"ready"}\n'));
              init.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
            } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
          }
          return nativeFetch(input, init);
        };
      }, { model, connection });
      await installObservationFixture(page);
      await page.route('**/api/**', async route => {
        const request = route.request(), url = new URL(request.url());
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const body = request.method() === 'GET' ? {} : request.postDataJSON();
        const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
        if (url.pathname === '/api/files/search') {
          searches.push(body);
          return json({ items: [{ name: 'nested.ts', path: `${body.workspace}/src/nested.ts`, relativePath: 'src/nested.ts', type: 'file' }], incomplete: false, errors: [] });
        }
        if (url.pathname === '/api/auth/me') return json({ authEnabled: false, user: { userId: 'workspace-owner', username: 'workspace-owner', displayName: 'Workspace owner' } });
        if (url.pathname === '/api/engine-connections') return json({ connections: [connection] });
        // Choosing a manual engine is a user action, not a URL parameter: the picker calls `select` and expects the
        // chosen connection back. Only the manual_remote iteration may ask; the builtin engine is the default choice.
        if (url.pathname === `/api/engine-connections/${connection.connection_id}/select` && request.method() === 'POST') {
          assert.equal(kind, 'manual_remote', 'only a manual engine needs an explicit selection');
          assert.deepEqual(body, { expected_revision: connection.connection_revision }, 'the selection is guarded by the revision the picker saw');
          return json(connection);
        }
        if (url.pathname === '/api/devices') return json({ items: devices, default_device_id: 'remote-b' });
        if (url.pathname === '/api/devices/status') return json(createDeviceStatusFixture([
          { device_id: 'local', type: 'local' }, { device_id: 'offline', type: 'http', online: false },
          { device_id: 'remote-a', type: 'http', online: true }, { device_id: 'remote-b', type: 'http', online: remoteBOnline },
        ]));
        // Projects belong to the authenticated account, not to an Engine: the registry is read and written
        // without the retired connection_id query parameter (backend ignores it; devices are validated per session).
        if (url.pathname === '/api/projects' || url.pathname.startsWith('/api/projects/')) {
          assert.equal(url.searchParams.has('connection_id'), false, 'project requests are owner-wide and carry no connection_id');
        }
        if (url.pathname === '/api/projects') return json({ items: projects });
        if (url.pathname.startsWith('/api/projects/') && request.method() === 'DELETE') {
          const id = url.pathname.split('/').at(-1);
          const index = projects.findIndex(project => project.id === id);
          assert.ok(index >= 0);
          projects.splice(index, 1);
          for (const session of sessions.values()) if (session.project_id === id) session.project_id = null;
          return json({ success: true });
        }
        if (url.pathname === '/api/models/available' || url.pathname === '/api/models') return json({ items: [model] });
        if (url.pathname === '/api/models/model-policy') return json([]);
        if (url.pathname === '/api/settings') return json({});
        if (request.method() === 'GET' && url.pathname === '/api/permission/ai-review-model') return json({ model_id: null, available: [] });
        if (request.method() === 'GET' && url.pathname === '/api/models/session-title-model') return json({ model_id: null, available: [] });
        if (url.pathname === '/api/permission/presets') return json({ presets: [] });
        if (['/api/providers', '/api/tools', '/api/skills'].includes(url.pathname)) return json({ items: [] });
        if (url.pathname === '/api/sessions/create') {
          creates.push(body);
          if (body.standalone_device_id) {
            assert.equal(body.project_id, undefined); assert.equal(body.project_path, undefined); assert.equal(body.workspaces, undefined);
            if (kind === 'manual_remote') assert.notEqual(body.standalone_device_id, 'local');
          } else {
            assert.equal(body.project_id, 'project-remote'); assert.ok(body.workspaces.length);
          }
          if (!sessions.has(body.request_id)) {
            const id = `session-${sessions.size + 1}`;
            const workspaceId = `ws-fixture0000${sessions.size + 1}`;
            sessions.set(body.request_id, { id, binding_state: 'bound', connection_id: connection.connection_id, product_id: connection.product_id,
              engine_session_id: id, agent_id: 'workspace-agent', title: body.title, group_name: null,
              project_id: body.project_id || null, project_path: body.project_id ? body.workspaces[0].path : null,
              pinned: 0, archived: 0, created_at: '', updated_at: '',
              workspaces: body.workspaces || [{ id: workspaceId, device_id: body.standalone_device_id, path: `/data/workspaces/${workspaceId}` }],
              active_workspace_id: body.active_workspace_id || workspaceId });
          }
          if (createGate) { const gate = createGate; createGate = null; gate.started(); await gate.promise; }
          if (failCreate) { failCreate = false; return json({ code: 'ENGINE_UNAVAILABLE', error: '创建回包丢失', retryable: true }, 503); }
          return json(sessions.get(body.request_id));
        }
        if (url.pathname === '/api/sessions/chat') {
          chats.push(body);
          const session = [...sessions.values()].find(item => item.id === body.session_id);
          assert.ok(session, 'chat must refer to a persisted session');
          if (chats.length === 1 || body.content.includes('过期')) {
            assert.equal(body.workspaces, undefined, 'first standalone chat must reuse the backend binding');
            assert.equal(body.active_workspace_id, undefined);
          }
          if (chats.length === 1) {
            firstInput = {
              sessionId: session.id,
              row: { arrival: 1, kind: 'user_message', title: '', content: body.content, request_id: body.request_id, attachments: [] },
            };
            return json({ code: 'ENGINE_UNAVAILABLE', error: '消息回包丢失', retryable: true }, 503);
          }
          return json({ status: chats.some(item => item !== body && item.request_id === body.request_id) ? 'already_delivered' : 'delivered' });
        }
        if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, [...sessions.values()]);
        if (url.pathname === '/api/sessions/status') return json({ items: [...sessions.values()].map(idleSessionStatus), server_time: new Date().toISOString() });
        if (url.pathname === '/api/sessions/timeline/read') {
          const session = [...sessions.values()].find(item => item.id === body.session_id);
          if (session && body.agent_id === session.agent_id && body.run_id === undefined && body.before === undefined) {
            const opening = observationOpening(session.id, session.agent_id, { agent });
            if (firstInput?.sessionId === session.id) opening.snapshot.queued_inputs = [firstInput.row];
            return json(opening);
          }
        }
        if (url.pathname === '/api/sessions/mark-read') return json({ success: true });
        if (url.pathname === '/api/files/list') {
          fileLists.push(body);
          return json({ deviceId: body.deviceId, path: body.path, entries: [{ name: 'metadata-workspace.txt', type: 'file', size: 12 }] });
        }
        if (url.pathname === '/api/files/batch-list') return json({ results: body.paths.map(path => ({ path, entries: [] })) });
        if (url.pathname === '/api/git/status') return json({ device_id: url.searchParams.get('device_id'), path: url.searchParams.get('path'), state: 'not_repo', repo_root: '', reason: '' });
        if (url.pathname === '/api/terminals/list') return json({ terminals: [] });
        if (url.pathname === '/api/sessions/processes') return json({ session_id: body.session_id, processes: [], records: [] });
        unexpected.push({ path: url.pathname, body });
        return json({}, 501);
      });
      const trigger = () => page.getByRole('button', { name: /^选择项目：/ });
      const menu = () => page.getByRole('dialog', { name: '选择项目', exact: true });
      const deviceMenu = () => page.getByRole('dialog', { name: '选择设备', exact: true });
      const editor = () => page.locator('.home-view .cm-content[contenteditable=true]');
      const send = () => page.getByRole('button', { name: '发送 (Enter)', exact: true });
      const state = () => page.evaluate(() => {
        const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app');
        return { session: store.currentSessionId, device: store.currentDeviceId, standalone: store.standaloneDeviceId, path: store.currentWorkspace,
          project: store.currentProjectId, independent: store.isSessionIndependent, binding: store.currentWorkspaceBinding };
      });
      async function openMenu() { await trigger().click(); await menu().waitFor(); }
      async function chooseDevice(name) {
        await openMenu();
        await menu().getByRole('button', { name: /^选择设备：/ }).click();
        await deviceMenu().getByRole('button', { name: new RegExp(`^${name}`) }).click();
        await menu().waitFor({ state: 'hidden' });
      }
      async function post(path) {
        const response = page.waitForResponse(response => response.url().endsWith(`/api/sessions/${path}`));
        await send().click(); await (await response).finished();
      }
      async function showWorkspaceFile() {
        const toggle = page.locator('button.workspace-fixed-toggle');
        await toggle.waitFor();
        if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
        const launcher = page.getByRole('button', { name: '文件', exact: true });
        const file = page.getByText('metadata-workspace.txt', { exact: true }).first();
        await launcher.or(file).first().waitFor();
        if (await launcher.isVisible()) await launcher.click();
        await file.waitFor();
      }
  try {
    await page.goto(`${origin}/#/`);
    if (kind === 'manual_remote') {
      // The product no longer reads `?engine=` from the URL: choosing a manual engine goes through the home
      // picker (the same path a user takes), which selects the connection for this window.
      await page.getByRole('button', { name: /^切换引擎/ }).click();
      const engineMenu = page.getByRole('dialog', { name: '选择Harness运行位置', exact: true });
      await engineMenu.getByRole('button', { name: new RegExp(`^${connection.name}`) }).click();
      await engineMenu.waitFor({ state: 'hidden' });
    }
    await trigger().filter({ hasText: '本机 · 无项目' }).waitFor();
    assert.equal((await state()).device, 'local');
    await editor().fill('@');
    await page.getByText('文件和文件夹', { exact: true }).click();
    await page.getByRole('dialog', { name: '引用文件或文件夹' }).getByText('请先选择带工作目录的项目，或开始对话后再引用文件').waitFor();
    await editor().press('Enter');
    assert.equal(searches.length, 0); assert.equal(creates.length, 0); assert.equal(chats.length, 0);
    await editor().press('Escape'); await editor().fill('');
    await openMenu();
    assert.equal(await menu().getByRole('button', { name: '本机 · 无项目', exact: true }).count(), 1);
    assert.equal(await page.locator('button button').count(), 0, 'interactive controls must not be nested buttons');
    await menu().getByRole('button', { name: /^选择设备：/ }).click();
    await deviceMenu().getByRole('button', { name: /^开发机 A/ }).waitFor();
    const localOption = deviceMenu().getByRole('button', { name: /^本机/ });
    await localOption.waitFor();
    assert.equal(await localOption.isEnabled(), true, 'an authorized remote with a ready selection can still show the built-in device');
    assert.equal(await deviceMenu().getByRole('button', { name: /^离线设备/ }).isDisabled(), true);
    assert.equal(await deviceMenu().getByRole('button', { name: /^禁用设备/ }).count(), 0);
    await deviceMenu().getByRole('button', { name: /^开发机 B/ }).click();
    await menu().waitFor({ state: 'hidden' });
    assert.equal((await state()).device, 'remote-b');
    await openMenu();
    await menu().getByRole('button', { name: /^远端项目 1 个目录$/ }).click();
    await trigger().filter({ hasText: '远端项目' }).waitFor();
    assert.equal((await state()).project, 'project-remote');
    await editor().fill('@nested');
    await page.getByRole('option', { name: 'src/nested.ts', exact: true }).click();
    assert.deepEqual(searches.at(-1), { deviceId: 'remote-a', workspace: '/project/remote', query: 'nested' });
    assert.equal(await editor().innerText(), 'nested.ts');
    assert.equal(creates.length, 0, 'project file mentions do not create sessions');
    await editor().fill('');
    await openMenu();
    await menu().getByRole('button', { name: '开发机 B · 无项目', exact: true }).click();
    assert.equal((await state()).device, 'remote-b'); assert.equal((await state()).binding, null);
    await openMenu();
    await menu().getByRole('button', { name: '新建项目', exact: true }).click();
    const projectDialog = page.getByRole('dialog', { name: '新建项目', exact: true });
    await projectDialog.getByRole('button', { name: '取消', exact: true }).click();
    await projectDialog.waitFor({ state: 'hidden' });
    // Reordering and temporary offline status keep the explicit choice, including on empty bindings.
    devices = devices.toReversed(); remoteBOnline = false;
    await openMenu();
    await menu().getByRole('button', { name: '开发机 B · 无项目', exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').deviceInfo['remote-b']?.online === false);
    assert.equal((await state()).device, 'remote-b');
    assert.equal(await menu().getByRole('button', { name: '开发机 B · 无项目', exact: true }).isDisabled(), true);
    await page.keyboard.press('Escape'); await menu().waitFor({ state: 'hidden' });
    await editor().fill('独立设备首条消息'); await send().click();
    await page.getByText('请选择当前引擎可用的设备', { exact: true }).waitFor();
    assert.equal(creates.length, 0);
    remoteBOnline = true;
    await openMenu();
    await page.waitForFunction(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').deviceInfo['remote-b']?.online === true);
    await menu().getByRole('button', { name: '开发机 B · 无项目', exact: true }).click();
    await post('create'); // allocation persisted but create response lost
    await page.getByText(unavailableMessage, { exact: true }).last().waitFor();
    assert.ok((await editor().innerText()).includes('独立设备首条消息'));
    await post('chat'); // The same allocation is recovered, then the accepted first input loses its response.
    await page.waitForURL('**/#/chat/session-1');
    await waitForObservationSubscription(page, 'session-1', 1, 'workspace-agent');
    await page.getByRole('group', { name: '未读用户消息', exact: true }).getByText('独立设备首条消息', { exact: true }).waitFor();
    assert.equal(creates.length, 2); assert.deepEqual(creates[0], creates[1]);
    assert.equal(chats.length, 1, 'the first screen and subscription recover the original input');
    assert.equal(chats[0].request_id, firstInput.row.request_id);
    assert.equal(creates[0].standalone_device_id, 'remote-b');
    await showWorkspaceFile();
    const restored = await state();
    assert.equal(restored.independent, true); assert.equal(restored.project, null); assert.equal(restored.device, 'remote-b');
    await page.locator('.chat-statusbar').getByText('开发机 B · 无项目', { exact: true }).waitFor();
    await page.getByRole('button', { name: '开发机 B · 无项目', exact: true }).waitFor();
    assert.ok(restored.path.endsWith('/ws-fixture00001')); assert.ok(!restored.path.endsWith('/session-1'));
    assert.ok(fileLists.some(item => item.deviceId === 'remote-b' && item.path === restored.path));
    assert.equal(await page.getByRole('button', { name: /^切换当前目录：/ }).count(), 0, 'standalone has no project-directory submenu');
    // The header association is still inspectable: hovering it shows the one allocated device directory.
    const headerTrigger = page.locator('.chat-statusbar .statusbar-project.project-trigger');
    await headerTrigger.hover();
    const workspaceList = page.getByRole('list', { name: '工作目录', exact: true });
    await workspaceList.waitFor();
    const allocated = workspaceList.getByRole('listitem');
    assert.equal(await allocated.count(), 1, 'a standalone session lists exactly its own directory');
    assert.equal(await allocated.locator('.directory-device-name').innerText(), '开发机 B');
    assert.equal(await allocated.locator('.directory-path').getAttribute('title'), restored.path);
    assert.equal(await page.getByRole('list', { name: '项目目录', exact: true }).count(), 0, 'an allocated directory is not presented as project directories');
    await page.mouse.move(0, 0);
    await workspaceList.waitFor({ state: 'hidden' });
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app')
      .applyAgentWorkspace({ id: '', cwd: '', spaces: [] }, null));
    assert.deepEqual(await state(), restored, 'an empty engine workspace declaration cannot clear metadata binding');
    await page.reload();
    await showWorkspaceFile();
    assert.deepEqual(await state(), restored, 'metadata restores an allocated standalone directory without engine workspace docs');
    await page.locator('.chat-statusbar').getByText('开发机 B · 无项目', { exact: true }).waitFor();
    await page.getByRole('button', { name: '开发机 B · 无项目', exact: true }).waitFor();
    const chatEditor = page.locator('.chat-view .cm-content[contenteditable=true]').last();
    await chatEditor.fill('@nested');
    await page.getByRole('option', { name: 'src/nested.ts', exact: true }).click();
    assert.deepEqual(searches.at(-1), { deviceId: restored.device, workspace: restored.path, query: 'nested' });
    await post('chat');
    assert.equal(chats.at(-1).content, `[nested.ts](file://${restored.device}${restored.path}/src/nested.ts)`);
    await chatEditor.fill('刷新后继续聊天'); await post('chat');
    assert.deepEqual(chats.at(-1).workspaces, restored.binding.workspaces);
    assert.equal(chats.at(-1).active_workspace_id, restored.binding.active_workspace_id);
    // An old create response cannot apply its binding, clear a newer choice or navigate away.
    await page.getByTestId('btn-new-session').click();
    await trigger().waitFor();
    await chooseDevice('开发机 A');
    await editor().fill('过期创建仍发送捕获位置');
    let release, started;
    const began = new Promise(resolve => { started = resolve; });
    createGate = { started, promise: new Promise(resolve => { release = resolve; }) };
    await send().click(); await began;
    await chooseDevice('开发机 B');
    const posted = page.waitForResponse(response => response.url().endsWith('/api/sessions/chat'));
    release(); await (await posted).finished();
    assert.equal((await state()).session, null); assert.equal((await state()).device, 'remote-b'); assert.equal((await state()).path, '');
    assert.ok((await editor().innerText()).includes('过期创建仍发送捕获位置'));
    assert.equal(creates.at(-1).standalone_device_id, 'remote-a');
    const oldRequest = creates.at(-1).request_id;
    await post('chat');
    await page.waitForURL('**/#/chat/session-3');
    assert.equal(creates.at(-1).standalone_device_id, 'remote-b'); assert.notEqual(creates.at(-1).request_id, oldRequest);
    if (kind === 'builtin_local') {
      await page.getByTestId('btn-new-session').click(); await trigger().waitFor();
      await chooseDevice('本机');
      await openMenu(); await menu().getByRole('button', { name: /^远端项目 1 个目录$/ }).click();
      assert.equal((await state()).standalone, 'local'); assert.equal((await state()).device, 'remote-a');
      await editor().fill('删除项目后的独立首发');
      failCreate = true; await post('create');
      await page.getByText(unavailableMessage, { exact: true }).last().waitFor();
      const failedProjectRequest = creates.at(-1).request_id;
      const version = await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').workspaceChoiceVersion);
      await openMenu(); await menu().getByRole('button', { name: '编辑项目：远端项目', exact: true }).click();
      const edit = page.getByRole('dialog', { name: '编辑项目', exact: true });
      await edit.getByRole('button', { name: '移除项目', exact: true }).click();
      await page.getByRole('dialog', { name: '移除项目', exact: true }).getByRole('button', { name: '移除', exact: true }).click();
      await edit.waitFor({ state: 'hidden' });
      const afterRemoval = await state();
      // Removing the project returns to the user's EXPLICIT standalone choice ('本机', chosen before the project), never to
      // the stale device the removed project happened to use (remote-a). Pinned by removeProject since 641e3937.
      assert.equal(afterRemoval.independent, true); assert.equal(afterRemoval.device, 'local'); assert.equal(afterRemoval.standalone, 'local');
      assert.equal(afterRemoval.binding, null); assert.equal(afterRemoval.path, '');
      assert.ok(await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').workspaceChoiceVersion) > version);
      await trigger().filter({ hasText: '本机 · 无项目' }).waitFor();
      await post('chat'); await page.waitForURL('**/#/chat/session-5');
      assert.equal(creates.at(-1).standalone_device_id, 'local'); assert.notEqual(creates.at(-1).request_id, failedProjectRequest);
      assert.equal(creates.at(-1).project_id, undefined); assert.equal(chats.at(-1).workspaces, undefined);
      // Existing session deletion uses the same store method while preserving its legacy path and concrete binding.
      const project = { id: 'retained-project', title: '保留目录项目', owner_user_id: 'workspace-owner', sort_order: 0, created_at: '', updated_at: '', workspaces: [
        { id: 'retained-space', project_id: 'retained-project', device_id: 'remote-a', path: '/legacy/retained', name: '保留目录', sort_order: 0, created_at: '', updated_at: '' },
      ] };
      projects.push(project);
      const source = [...sessions.values()][0];
      sessions.set('retained-fixture', { ...source, id: 'retained-session', engine_session_id: 'retained-session', title: '保留目录会话', project_id: project.id,
        project_path: '/legacy/retained', workspaces: project.workspaces.map(({ id, device_id, path, name }) => ({ id, device_id, path, name })), active_workspace_id: 'retained-space' });
      await page.goto(`${origin}/#/chat/retained-session`);
      await page.waitForFunction(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').currentWorkspace === '/legacy/retained');
      // Opening the session by route does not reload the project catalogue (the product refreshes it on
      // explicit actions), so the project just added to the fixture is not loaded yet and a project-bound
      // session has no binding to derive from it. Load it the way the product does before taking the
      // "before removal" baseline; otherwise the retention checks below compare against a binding that
      // was never derived.
      await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').loadProjects());
      const original = await state();
      assert.deepEqual(original.binding?.workspaces.map(({ id, device_id, path }) => ({ id, device_id, path })), project.workspaces.map(({ id, device_id, path }) => ({ id, device_id, path })), 'the baseline is the concrete binding the session was opened with');
      await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').removeProject('retained-project'));
      const detached = await state();
      assert.equal(detached.project, null); assert.equal(detached.path, original.path); assert.equal(detached.device, original.device);
      assert.deepEqual(detached.binding, original.binding);
      assert.equal(await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').currentProjectPath), '/legacy/retained');
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').currentWorkspace === '/legacy/retained');
      // The path is restored synchronously from session metadata, but the binding is filtered by the device
      // catalogue, which loads asynchronously after a reload. Wait for it (event-driven, like the deviceInfo
      // waits above) instead of asserting against the moment before the catalogue arrives.
      await page.waitForFunction(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').currentWorkspaceBinding !== null);
      assert.deepEqual((await state()).binding, original.binding);
      const count = creates.length;
      await page.locator('.chat-view .cm-content[contenteditable=true]').last().fill('项目删除后仍用原目录'); await post('chat');
      assert.equal(creates.length, count); assert.deepEqual(chats.at(-1).workspaces, original.binding.workspaces);
    }
    assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
    console.log(`PASS ${kind}: default/filter, complete standalone row, separate device control, project/create dialog, stable refresh/offline choice, idempotent create retry and first-input observation, metadata-only reload/file tree/continuation, stale create isolation`);
  } catch (error) {
    console.error({ kind, state: await state().catch(() => null), errors, unexpected, creates, chats, body: await page.locator('body').innerText() });
    throw error;
  } finally {
    // The fixture document is retired while its routes still exist; the runner closes the context afterwards.
    await closeFixturePage(page);
  }
  });
}
