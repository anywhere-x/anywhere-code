// Real homepage, project editing, route re-entry and Git badge; all APIs are fixtures.
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationOpening, waitForObservationSubscription } from './fixtures/sessionObservation.mjs';
import assert from 'node:assert/strict';
import { createEngineConnectionFixture } from './fixtures/engineContext.mjs';
import { composerStatusPlacementChecks, directoryMenuLayoutChecks } from './composerEntryAlignmentChecks.browser.mjs';
import { createRequire } from 'node:module';
import { readFile, mkdir } from 'node:fs/promises';
async function expectAlignedRow(text, peer, label, { adjacent = false } = {}) {
  const [left, right] = await Promise.all([text.boundingBox(), peer.boundingBox()]);
  assert.ok(left && right && left.x + left.width <= right.x + 1, `${label} stay ordered without overlapping`);
  if (adjacent) assert.ok(right.x - left.x - left.width <= 12, `${label} stay together`);
  assert.ok(Math.abs((left.y + left.height / 2) - (right.y + right.height / 2)) <= 1,
    `${label} share the same vertical center`);
}
async function expectMatchingTextSize(left, right) {
  const metrics = locator => locator.evaluate(element => {
    const { fontSize, lineHeight } = getComputedStyle(element);
    return { fontSize, lineHeight };
  });
  assert.deepEqual(await metrics(left), await metrics(right), 'text on the same row shares its type size and line height');
}

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, 'CHAT_TEST_URL must point to this run’s isolated browser fixture server');
const connection = { ...createEngineConnectionFixture('fixture'), local_device_allowed: true };
const artifacts = process.env.PROJECT_CARD_ARTIFACTS;
if (artifacts) await mkdir(artifacts, { recursive: true });
const workspace = (id, name, deviceId, path, projectId = 'project') => ({
  id, project_id: projectId, device_id: deviceId, path, name, sort_order: 0,
  created_at: '', updated_at: '',
});
const projects = [
  { id: 'project', owner_user_id: 'fixture', sort_order: 0, created_at: '', updated_at: '', title: '测试项目', workspaces: [
    workspace('web', '网页', 'local', '/work/web'),
    workspace('engine', '引擎', 'remote', '/work/engine'),
  ] },
  { id: 'other', owner_user_id: 'fixture', sort_order: 1, created_at: '', updated_at: '', title: '其他项目', workspaces: [workspace('notes', '笔记', 'local', '/work/notes', 'other')] },
];
const { initial } = JSON.parse(await readFile(new URL('./fixtures/timeline-sse-mix.json', import.meta.url), 'utf8'));
const orderedProject = project => ({ ...project, workspaces: [...project.workspaces].sort((a, b) => a.sort_order - b.sort_order) });
const workspaceEntries = workspaces => workspaces.map(({ id, device_id, path, name }) => ({ id, device_id, path, name }));
const model = {
  id: 'workspace-model', model: 'fixture-model', provider_id: 'fixture-provider',
  provider_type: 'openai', provider_enabled: 1, enabled: 1, api_format: 'responses',
  thinking_options: [{ value: 'off', label: '不思考' }], input_types: ['text'],
  capabilities: { tool_calling: true, structured_output: false, reasoning: false },
};
// Product session metadata has its own persisted binding, independent of the project registry.
const projectSession = {
  id: 'workspace-session', binding_state: 'bound', connection_id: connection.connection_id,
  deployment_id: connection.deployment_id, product_id: connection.product_id,
  engine_session_id: 'workspace-session', agent_id: 'agent-fixture', title: '目录实时反馈',
  project_id: 'project', project_path: null, group_name: null, pinned: 0, archived: 0, created_at: '', updated_at: '',
  workspaces: [{ id: 'engine', device_id: 'remote', path: '/work/engine', name: '引擎' }], active_workspace_id: 'engine',
};
function engineWorkspace(workspaces, activeId) {
  const active = workspaces.find(workspace => workspace.id === activeId);
  assert.ok(active, 'the engine fixture can confirm only a delivered workspace');
  return { id: active.id, cwd: active.path, list: workspaces.map(({ id, device_id, path, name }) => ({
    id, device: device_id, cwd: path, ...(name ? { name } : {}),
  })) };
}
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({locale: "zh-CN", hasTouch: true, viewport: { width: 1200, height: 850 } });
  page.setDefaultTimeout(10000);
  const errors = [], unexpected = [], gitRequests = [], directoryRequests = [], workspaceWrites = [];
  let failCreate = false, createdCount = 0;
  let gitRefreshGate = null;
  let remoteOnline = true, remoteEnabled = true;
  let localDeviceName = '本机';
  let longGitDetails = false;
  const longRepoRoot = '/work/very-long-parent-directory-for-git-tooltip/多语言项目/another-long-parent-directory/客户端仓库-visible-repository-tail';
  const longGitBranch = 'feature/very-long-branch-segment-for-tooltip-layout/多语言分支-and-responsive-verification';
  const removedProjects = [];
  let failDirectoryOnce = false, holdLocalDirectory = false, releaseLocalDirectory;
  let remoteBootstrapGate = null;
  let holdClosedDirectory = false, releaseClosedDirectory;
  const workspaceChats = [];
  let engineAgent = {
    ...initial.agent,
    model: { id: model.id, name: model.model, provider: 'openai-responses', thinking_level: 'off' },
    permission: { preset: 'workspace_default', presence: 'attended', attitude: 'cautious' },
    workspace: null,
  };
  async function emitEngineWorkspace(workspace, requestId = engineAgent.config_request_id) {
    engineAgent = { ...engineAgent, rev: engineAgent.rev + 1, workspace, config_request_id: requestId };
    const { snapshot } = observationOpening(projectSession.id, projectSession.agent_id, { agent: engineAgent });
    await page.evaluate(snapshot => {
      window.__observationFixture.update(snapshot.session_id, { snapshot });
    }, snapshot);
  }
  async function confirmWorkspace(request) {
    await emitEngineWorkspace(engineWorkspace(request.workspaces, request.active_workspace_id), request.request_id);
  }
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { window.__copiedPath = text; },
    } });
  });
  await installObservationFixture(page);
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const body = request.method() === 'GET' ? null : request.postDataJSON();
    if (url.pathname === '/api/files/list') directoryRequests.push(body);
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/auth/me') return json({ authEnabled: false, user: { userId: 'fixture', username: 'fixture', displayName: 'Fixture' } });
    if (url.pathname === '/api/engine-connections') return json({ connections: [connection] });
    if (url.pathname === '/api/devices') return json({ items: [
      { id: 'local', device_id: 'local', name: localDeviceName, type: 'local', enabled: true, config: { root_path: '/work' } },
      { id: 'remote', device_id: 'remote', name: '开发机', type: 'http', enabled: remoteEnabled, config: {} },
    ], default_device_id: 'local' });
    if (url.pathname === '/api/devices/status') return json(createDeviceStatusFixture([
      { device_id: 'local', type: 'local', root_path: '/work' },
      { device_id: 'remote', online: remoteOnline, root_path: '/work', ...(remoteOnline ? {} : { error: 'fixture remote offline' }) },
    ]));
    if (url.pathname === '/api/projects' || url.pathname.startsWith('/api/projects/')) {
      assert.equal(url.searchParams.has('connection_id'), false, 'projects are owned by the account independently of the current Engine');
    }
    if (url.pathname === '/api/projects') {
      if (request.method() === 'POST') {
        if (failCreate) return json({ error: '模拟保存失败' }, 503);
        const created = { id: 'created-project', owner_user_id: 'fixture', sort_order: projects.length, created_at: '', updated_at: '', title: body.title, workspaces: body.workspaces.map((item, index) => ({ ...workspace(`created-${index}`, item.name || '', item.device_id, item.path, 'created-project'), sort_order: index + 1 })) };
        projects.push(created); createdCount++;
        return json(created);
      }
      return json({ items: projects.map(orderedProject) });
    }
    if (url.pathname === '/api/projects/created-project' && request.method() === 'DELETE') {
      removedProjects.push('created-project');
      projects.splice(projects.findIndex(item => item.id === 'created-project'), 1);
      return json({ success: true });
    }
    if (url.pathname === '/api/projects/project' && request.method() === 'PATCH') {
      projects[0].title = body.title;
      return json(projects[0]);
    }
    if (/^\/api\/projects\/[^/]+\/workspaces$/.test(url.pathname) && request.method() === 'POST') {
      const projectId = url.pathname.split('/')[3];
      const project = projects.find(item => item.id === projectId);
      assert.ok(project, `fixture project exists: ${projectId}`);
      const added = { ...workspace(`added-${workspaceWrites.length}`, body.name || '', body.device_id, body.path, projectId), sort_order: Math.max(0, ...project.workspaces.map(item => item.sort_order)) + 1 };
      project.workspaces.push(added);
      workspaceWrites.push({ operation: 'add', id: added.id, body });
      return json(orderedProject(project));
    }
    if (/^\/api\/projects\/[^/]+\/workspaces\/[^/]+$/.test(url.pathname) && request.method() === 'DELETE') {
      const projectId = url.pathname.split('/')[3], workspaceId = url.pathname.split('/').at(-1);
      const project = projects.find(item => item.id === projectId);
      assert.ok(project, `fixture project exists: ${projectId}`);
      assert.ok(project.workspaces.some(item => item.id === workspaceId), `fixture workspace exists: ${workspaceId}`);
      project.workspaces = project.workspaces.filter(item => item.id !== workspaceId);
      workspaceWrites.push({ operation: 'remove', id: workspaceId });
      return json(orderedProject(project));
    }
    if (/^\/api\/projects\/[^/]+\/workspaces\/[^/]+$/.test(url.pathname) && request.method() === 'PATCH') {
      const projectId = url.pathname.split('/')[3], workspaceId = url.pathname.split('/').at(-1);
      const project = projects.find(item => item.id === projectId);
      assert.ok(project, `fixture project exists: ${projectId}`);
      workspaceWrites.push({ id: workspaceId, body });
      Object.assign(project.workspaces.find(item => item.id === workspaceId), body);
      return json(orderedProject(project));
    }
    if (url.pathname === '/api/files/browser-roots') return json({ deviceId: body.deviceId, os: 'linux', home: '/work', user_home: `/home/${body.deviceId}`, locations: [
      { id: 'home', name: '用户目录', path: `/home/${body.deviceId}` },
      { id: 'desktop', name: '桌面', path: `/home/${body.deviceId}/Desktop` },
      { id: 'downloads', name: '下载', path: `/home/${body.deviceId}/Downloads` },
      { id: 'documents', name: '文稿', path: `/home/${body.deviceId}/Documents` },
    ], roots: [{ name: '设备数据', path: '/work' }] });
    if (url.pathname === '/api/files/list' && body.deviceId === 'remote' && remoteBootstrapGate) {
      const held = remoteBootstrapGate; remoteBootstrapGate = null;
      held.started(body.path); await held.gate;
      if (held.fail) return json({ error: '过期引导目录加载失败' }, 503);
      return json({ deviceId: body.deviceId, path: body.path, entries: [{ name: 'bootstrap-remote-fact', type: 'directory' }] });
    }
    if (url.pathname === '/api/files/list' && body.path === '/work/closed-pending' && holdClosedDirectory) {
      await new Promise(resolve => { releaseClosedDirectory = resolve; });
      return json({ deviceId: body.deviceId, path: body.path, entries: [{ name: 'closed-picker-fact', type: 'directory' }] });
    }
    if (url.pathname === '/api/files/list' && body.path === '/work/delayed' && body.deviceId === 'local' && holdLocalDirectory) {
      await new Promise(resolve => { releaseLocalDirectory = resolve; });
      return json({ deviceId: 'local', path: '/work/delayed', entries: [{ name: 'stale-local', type: 'directory' }] });
    }
    if (url.pathname === '/api/files/list' && body.path === '/work/new-project' && failDirectoryOnce) {
      failDirectoryOnce = false;
      return json({ error: '模拟目录加载失败' }, 503);
    }
    if (url.pathname === '/api/files/list') return json({ deviceId: body.deviceId, path: body.path, entries: body.path === '/work' ? [
      { name: 'web', type: 'directory' }, { name: 'engine', type: 'directory' }, { name: 'new-project', type: 'directory' },
    ] : body.path === '/work/new-project' ? [
      { name: 'src', type: 'directory' }, { name: 'docs', type: 'directory' }, { name: 'assets', type: 'directory' },
    ] : body.path === '/work/new-project/src' ? [{ name: 'components', type: 'directory' }] : [] });
    if (url.pathname === '/api/git/status') {
      const path = url.searchParams.get('path'), deviceId = url.searchParams.get('device_id');
      gitRequests.push({ path, deviceId });
      if (gitRefreshGate) {
        const held = gitRefreshGate;
        gitRefreshGate = null;
        held.started({ path, deviceId });
        await held.gate;
      }
      const state = path === '/work/notes' ? 'not_repo' : 'repo';
      const branch = longGitDetails ? longGitBranch : deviceId === 'remote' ? 'feature/engine' : 'main';
      return json({ device_id: deviceId, path, state, repo_root: state === 'repo' ? longGitDetails ? longRepoRoot : path : '',
        branch, commit: 'abc1234', detached: false, upstream: `origin/${branch}`,
        ahead: deviceId === 'remote' ? 2 : 0, behind: deviceId === 'remote' ? 1 : 0,
        changed: deviceId === 'remote' ? 5 : 3, reason: state === 'not_repo' ? '当前目录不是 git 仓库' : '',
      });
    }
    if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, [projectSession]);
    if (url.pathname === '/api/sessions/timeline/read' && request.method() === 'POST'
      && body?.session_id === projectSession.id && body.agent_id === projectSession.agent_id
      && body.run_id === undefined && body.before === undefined) {
      return json(observationOpening(projectSession.id, projectSession.agent_id, { agent: engineAgent }));
    }
    if (url.pathname === '/api/sessions/chat' && request.method() === 'POST') {
      workspaceChats.push(body);
      assert.equal(body.session_id, projectSession.id);
      if (Array.isArray(body.workspaces) && body.active_workspace_id) {
        projectSession.workspaces = workspaceEntries(body.workspaces);
        projectSession.active_workspace_id = body.active_workspace_id;
      }
      // Delivery persists the product binding; only an explicit engine docs frame confirms its position.
      return json({ status: 'delivered' });
    }
    if (url.pathname === '/api/sessions/mark-read') return json({success:true});
    if (url.pathname === '/api/files/batch-list') return json({results:body.paths.map(path=>({path,entries:[]}))});
    if (url.pathname === '/api/sessions/status') return json({ items: [idleSessionStatus(projectSession)], server_time: new Date().toISOString() });
    if (url.pathname === '/api/terminals/list') return json({ terminals: [] });
    if (url.pathname === '/api/sessions/processes') return json({ session_id: body.session_id, processes: [], records: [] });
    if (url.pathname === '/api/permission/presets') return json({ presets: [] });
    if (url.pathname === '/api/settings') return json({});
    if (url.pathname === '/api/models/model-policy') return json([]);
    if (['/api/models', '/api/models/available'].includes(url.pathname)) return json({ items: [model], total: 1 });
    if (['/api/providers', '/api/tools'].includes(url.pathname)) return json({ items: [], total: 0 });
    unexpected.push({ method: request.method(), path: url.pathname });
    return route.fulfill({ status: 501, body: '{}' });
  });
  const projectTrigger = () => page.getByRole('button', { name: /^选择项目：/ });
  const directoryTrigger = () => page.getByRole('button', { name: /^切换当前目录：/ });
  const projectMenu = page.getByRole('dialog', { name: '选择项目', exact: true });
  const directoryMenu = page.getByRole('dialog', { name: '切换当前目录', exact: true });
  const directoryOption = name => directoryMenu.locator('.dw-directory-option').filter({ has: page.getByText(name, { exact: true }) });
  const gitBadge = () => page.getByRole('button', { name: /^Git / });
  const binding = () => page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app');
    return { project: store.currentProjectId, active: store.currentWorkspaceId,
      path: store.currentWorkspace, device: store.currentDeviceId, workspaces: JSON.parse(JSON.stringify(store.sessionWorkspaces)) };
  });
  async function waitForMenuPaint(menu) {
    await menu.waitFor({ state: 'visible' });
    await menu.evaluate(root => new Promise(resolve => {
      const ready = () => {
        let visible = true;
        for (let element = root; element; element = element.parentElement) {
          const css = getComputedStyle(element);
          if (Number(css.opacity) < 1 || css.visibility !== 'visible') visible = false;
        }
        if (visible) resolve();
        else requestAnimationFrame(ready);
      };
      ready();
    }));
  }
  async function menuSelectionChecks(menu, { compact = false, devices = false } = {}) {
    await waitForMenuPaint(menu);
    await page.mouse.move(0, 0);
    assert.equal(await menu.locator('.dw-check').count(), 0, 'selection uses active highlighting without Check icons');
    const options = await menu.locator('.dw-option[aria-pressed]').evaluateAll(buttons => buttons.map(button => {
      const row = button.closest('.dw-project-row, .dw-standalone-row') || button;
      const rect = element => {
        const r = element.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      return { pressed: button.getAttribute('aria-pressed') === 'true', active: button.classList.contains('active'),
        background: getComputedStyle(row).backgroundColor, wholeRow: row !== button,
        row: rect(row), children: [...row.querySelectorAll(':scope > button')].map(child => ({ ...rect(child), background: getComputedStyle(child).backgroundColor })),
        height: button.getBoundingClientRect().height };
    }));
    assert.ok(options.length > 0);
    assert.equal(options.filter(option => option.pressed).length, 1, JSON.stringify(options));
    for (const option of options) {
      assert.equal(option.active, option.pressed, 'active highlighting follows aria-pressed');
      if (option.wholeRow) for (const child of option.children) {
        assert.equal(child.background, 'rgba(0, 0, 0, 0)', 'project/device/No project buttons share one row background');
        assert.ok(child.left >= option.row.left - 1 && child.right <= option.row.right + 1 && child.top >= option.row.top - 1 && child.bottom <= option.row.bottom + 1, 'the whole row background contains both selection and auxiliary buttons');
      }
    }
    const selected = options.find(option => option.pressed);
    assert.notEqual(selected.background, 'rgba(0, 0, 0, 0)', 'the selected row has a visible background');
    for (const option of options.filter(option => !option.pressed)) assert.notEqual(option.background, selected.background, 'active highlighting distinguishes the selected row');
    if (await menu.getAttribute('aria-label') === '选择项目') {
      const spacing = await menu.evaluate(root => {
        const standalone = root.querySelector('.dw-standalone-row')?.getBoundingClientRect();
        const projects = [...root.querySelectorAll('.dw-project-row')].map(row => row.getBoundingClientRect());
        return { standaloneGap: projects.length && standalone ? projects[0].top - standalone.bottom : null,
          projectGaps: projects.slice(1).map((row, index) => row.top - projects[index].bottom) };
      });
      assert.ok(spacing.standaloneGap >= 4, `No project and first project retain a visible gap: ${JSON.stringify(spacing)}`);
      for (const gap of spacing.projectGaps) assert.ok(gap >= 4, `project row highlights remain separated: ${JSON.stringify(spacing)}`);
    }
    if (devices) {
      const identities = await menu.locator('.dw-option').evaluateAll(buttons => buttons.map(button => ({
        text: button.textContent.trim(), name: button.querySelector('.dw-option-name')?.textContent.trim(),
        icons: button.querySelectorAll('svg').length, dots: button.querySelectorAll('.dw-status-dot').length,
      })));
      assert.deepEqual(identities.map(option => option.name), ['本机', '开发机']);
      for (const option of identities) {
        assert.equal(option.icons, 1, 'device menu options show a device icon');
        assert.equal(option.dots, 1, 'device menu options show their actual status dot');
        assert.equal(option.text, option.name, 'online device options contain only the device name without enabled/online text');
      }
      // Hover and selection paint each option's own box: two neighbouring devices must never read as one block.
      const deviceGaps = await menu.locator('.dw-option[aria-pressed]').evaluateAll(buttons => buttons.slice(1).map((button, index) =>
        button.getBoundingClientRect().top - buttons[index].getBoundingClientRect().bottom));
      for (const gap of deviceGaps) assert.ok(gap >= 4, `device options keep a visible gap between highlights: ${JSON.stringify(deviceGaps)}`);
    }
    if (compact) {
      await directoryMenuLayoutChecks(menu);
      assert.equal(await menu.getByRole('heading', { name: '切换工作空间', exact: true }).count(), 1);
      assert.doesNotMatch(await menu.innerText(), /已启用/, 'online local devices do not add enabled status text');
      const tags = await menu.locator('.dw-directory-option').evaluateAll(buttons => buttons.map(button => {
        const name = button.querySelector('.dw-device-name'), tag = name?.parentElement;
        const row = button.getBoundingClientRect(), box = tag?.getBoundingClientRect();
        return { name: name?.textContent.trim(), icons: tag?.querySelectorAll('svg').length,
          dots: tag?.querySelectorAll('.dw-status-dot').length, tagText: tag?.textContent.trim(),
          fits: Boolean(box && box.left >= row.left && box.right <= row.right && box.top >= row.top && box.bottom <= row.bottom) };
      }));
      assert.deepEqual(tags.map(tag => tag.name), ['本机', '开发机']);
      for (const tag of tags) {
        assert.equal(tag.icons, 1, `directory device tag includes an icon: ${JSON.stringify(tag)}`);
        assert.equal(tag.dots, 1, `directory device tag includes a real status dot: ${JSON.stringify(tag)}`);
        assert.equal(tag.tagText, tag.name, 'device tags contain the name without enabled/online filler text');
        assert.equal(tag.fits, true, 'device tag fits naturally inside the compact directory option');
      }
      const geometry = await menu.evaluate(root => {
        const bounds = root.getBoundingClientRect();
        return { left: bounds.left, right: bounds.right, viewport: innerWidth, overflow: root.scrollWidth - root.clientWidth };
      });
      assert.ok(geometry.left >= 0 && geometry.right <= geometry.viewport && geometry.overflow <= 1, `compact directory menu fits the viewport: ${JSON.stringify(geometry)}`);
    }
  }
  async function selectProject(name, directoryCount = '\\d+') {
    await projectTrigger().click();
    await projectMenu.getByRole('button', { name: new RegExp(`^${name} ${directoryCount} 个目录$`) }).click();
    await projectMenu.waitFor({ state: 'hidden' });
  }
  async function openEditor() {
    await projectTrigger().click();
    await projectMenu.getByRole('button', { name: `编辑项目：${projects[0].title}`, exact: true }).click();
    await page.getByRole('dialog', { name: '编辑项目', exact: true }).waitFor();
    return page.getByRole('dialog', { name: '编辑项目', exact: true });
  }
  async function saveEditor(editor) {
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
  }
  const editorRow = (editor, n) => editor.getByRole('region', { name: `工作区 ${n}`, exact: true });
  async function expectWorkspacePath(editor, n, path) {
    const titles = await editorRow(editor, n).locator('[title]').evaluateAll(elements => elements.map(element => element.title));
    assert.ok(titles.includes(path), `workspace ${n} keeps its complete path in a title: ${JSON.stringify(titles)}`);
  }
  async function compactEditorChecks(editor, theme, width) {
    const row = editorRow(editor, 2);
    const name = row.getByRole('textbox', { name: '工作区名称 2', exact: true });
    const primary = row.getByRole('button', { name: '设为主目录', exact: true });
    const change = row.getByRole('button', { name: '更换目录 2', exact: true });
    const remove = row.getByRole('button', { name: '移除目录 2', exact: true });
    await page.mouse.move(0, 0);
    await name.blur(); await primary.blur(); await change.blur(); await remove.blur();
    const opacity = target => target.evaluate(element => Number(getComputedStyle(element).opacity));
    if (width > 480) {
      assert.equal(await page.evaluate(() => matchMedia('(hover: hover)').matches), true, 'desktop verification uses a real hover-capable pointer');
      assert.equal(await opacity(primary), 0, 'set primary is quiet until hover or focus');
    } else {
      assert.ok(await opacity(primary) > 0, 'narrow screens retain discoverable primary controls');
    }
    await row.hover();
    await primary.waitFor({ state: 'visible' });
    assert.ok(await opacity(primary) > 0, 'hover reveals the set-primary action');
    assert.ok(await opacity(change) > 0, 'hover reveals a separately named change-directory action');
    await name.hover();
    await page.waitForFunction(() => {
      const wrapper = document.querySelector('input[aria-label="工作区名称 2"]')?.closest('.el-input__wrapper');
      return wrapper && getComputedStyle(wrapper).boxShadow.endsWith('0px 0px 0px 1px inset');
    });
    const hoverStyle = await name.evaluate(element => {
      const css = getComputedStyle(element.closest('.el-input__wrapper'));
      return { shadow: css.boxShadow, outline: css.outlineStyle === 'none' || css.outlineStyle === 'hidden' ? 0 : parseFloat(css.outlineWidth) };
    });
    assert.equal(hoverStyle.outline, 0, 'hover has no glowing outer outline');
    assert.equal((hoverStyle.shadow.match(/inset/g) || []).length, 1, 'hover shows a single thin inset border');
    await page.mouse.move(0, 0);
    await name.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    assert.equal(await name.evaluate(element => element === document.activeElement), true, 'keyboard traversal returns to the directly editable name');
    assert.ok(await opacity(primary) > 0, 'focus within the row reveals set primary');
    assert.ok(await opacity(change) > 0, 'focus within the row reveals change directory');
    await page.waitForFunction(() => {
      const input = document.querySelector('input[aria-label="工作区名称 2"]');
      const wrapper = input?.closest('.el-input__wrapper');
      const device = input?.closest('section')?.querySelector('[title="开发机"]');
      if (!wrapper || !device) return false;
      const shadow = getComputedStyle(wrapper).boxShadow;
      return shadow.startsWith(getComputedStyle(device).color) && shadow.endsWith('0px 0px 0px 1px inset');
    });
    const layout = await editor.evaluate(root => {
      const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      const dialog = root.matches('.el-dialog') ? root : root.querySelector('.el-dialog');
      const regions = [...root.querySelectorAll('section[aria-label]')];
      return { dialog: rect(dialog), viewport: innerWidth, overflow: dialog.scrollWidth - dialog.clientWidth,
        headerText: root.querySelector('header')?.textContent.trim() || '',
        inputStyles: [...root.querySelectorAll('input')].map(input => {
          const css = getComputedStyle(input.closest('.el-input__wrapper'));
          return { radius: parseFloat(css.borderTopLeftRadius), outline: css.outlineStyle === 'none' || css.outlineStyle === 'hidden' ? 0 : parseFloat(css.outlineWidth) };
        }),
        rows: regions.map((row, index) => {
          const name = row.querySelector('input');
          const remove = row.querySelector(`[aria-label="移除目录 ${index + 1}"]`);
          const change = row.querySelector(`[aria-label="更换目录 ${index + 1}"]`);
          const device = [...row.querySelectorAll('[title]')].find(element => ['本机', '开发机'].includes(element.title));
          const primary = row.querySelector('[aria-label="主目录"], [aria-label="设为主目录"]');
          const wrapper = name.closest('.el-input__wrapper');
          const wrapperStyle = getComputedStyle(wrapper);
          return { row: rect(row), name: rect(name), remove: rect(remove), change: rect(change), device: rect(device), primary: rect(primary),
            deviceIcons: device.querySelectorAll('svg').length, deviceText: device.textContent.trim(), deviceColor: getComputedStyle(device).color,
            statusDots: device.querySelectorAll('[role="img"][aria-label]').length,
            primaryText: primary.textContent.trim(), primaryIcons: primary.querySelectorAll('svg').length,
            changeText: change.textContent.trim(), changeIcons: change.querySelectorAll('svg').length,
            inputRadius: wrapper ? getComputedStyle(wrapper).borderTopLeftRadius : '',
            focusShadow: wrapper ? getComputedStyle(wrapper).boxShadow : '',
            focusOutline: wrapperStyle.outlineStyle === 'none' || wrapperStyle.outlineStyle === 'hidden' ? 0 : parseFloat(wrapperStyle.outlineWidth),
            fullPath: [...row.querySelectorAll('[title]')].some(element => element.title.startsWith('/work/')),
            visiblePath: row.innerText.includes('/work/'), removeText: remove.textContent.trim(), removeIcons: remove.querySelectorAll('svg').length };
        }) };
    });
    const detail = JSON.stringify({ theme, width, layout });
    if (artifacts) await editor.locator('.el-dialog').screenshot({ path: `${artifacts}/project-edit-compact-${theme}-${width}.png` });
    assert.ok(layout.dialog.left >= 0 && layout.dialog.right <= width + 1 && layout.overflow <= 1, detail);
    assert.doesNotMatch(layout.headerText, /此电脑|本机|开发机/, 'project header has no redundant current-device indicator');
    for (const style of layout.inputStyles) {
      assert.ok(style.radius <= 6, `project and workspace inputs use modest corner radii: ${detail}`);
      assert.equal(style.outline, 0, `inputs have no glowing outer outline: ${detail}`);
    }
    for (const item of layout.rows) {
      assert.ok(item.row.height <= 56, `workspace retains a compact single-line list height: ${detail}`);
      assert.equal(item.primaryText, '', 'primary status/action uses an icon with an accessible name');
      assert.equal(item.primaryIcons, 1, detail);
      assert.equal(item.changeText, '', 'change directory uses an icon with an accessible name');
      assert.equal(item.changeIcons, 1, detail);
      assert.ok(parseFloat(item.inputRadius) <= 6, `name input uses a modest corner radius: ${detail}`);
      assert.equal(item.fullPath, true, detail);
      assert.equal(item.visiblePath, false, 'full paths remain available through title without a second visible path line');
      assert.equal(item.deviceIcons, 1, detail);
      assert.equal(item.statusDots, 1, 'each device retains an accessible status indicator');
      assert.equal(item.removeText, '', 'the final removal action is an icon rather than a text label');
      assert.equal(item.removeIcons, 1, detail);
      assert.ok(item.primary.right <= item.device.left + 1, `primary stays left of device identity: ${detail}`);
      for (const target of [item.name, item.primary, item.device, item.remove, item.change]) {
        assert.ok(target.width > 0 && target.height > 0 && target.left >= item.row.left - 1 && target.right <= item.row.right + 1 && target.top >= item.row.top - 1 && target.bottom <= item.row.bottom + 1, detail);
      }
      assert.ok(item.name.right <= item.change.left + 1 && item.change.right <= item.primary.left + 1 && item.device.right <= item.remove.left + 1, `name, change, primary, device and Close retain their horizontal order: ${detail}`);
      for (const target of [item.primary, item.device, item.remove, item.change]) assert.ok(target.top < item.name.bottom && target.bottom > item.name.top, `desktop and narrow controls share one line: ${detail}`);
    }
    assert.notEqual(layout.rows[1].focusShadow, 'none', `the editable input retains its full focus border: ${detail}`);
    assert.equal(layout.rows[1].focusOutline, 0, `the editable input has no glowing outer focus outline: ${detail}`);
    assert.ok(layout.rows[1].focusShadow.startsWith(layout.rows[1].deviceColor), `the focus border uses the muted text tone rather than a blue accent: ${detail}`);
    console.log('PASS compact project editor hover/focus, editable name, full path title, primary/device/Close order', detail);
  }
  await page.goto(`${origin}/#/`);
  await projectTrigger().waitFor().catch(async error => { console.error({ errors, unexpected, body: await page.locator('body').innerText() }); if (artifacts) await page.screenshot({ path: `${artifacts}/failure.png` }); throw error; });
  const beforeHover = await binding();
  const detailsTrigger = page.getByRole('button', { name: '查看项目详情：测试项目', exact: true });
  const details = page.getByRole('region', { name: '项目详情：测试项目', exact: true });
  const projectRow = page.locator('.project-row').filter({ has: detailsTrigger });
  assert.equal(await projectRow.locator('svg.device-type-icon, .session-engine-mark').count(), 0, 'project headings do not borrow a device or engine icon');
  assert.deepEqual(gitRequests, [], 'Git requests wait until a project card opens');
  await detailsTrigger.hover();
  await details.waitFor();
  const projectTitle = details.getByText('测试项目', { exact: true });
  const sessionCount = details.getByText('1 个会话', { exact: true });
  const sidebarDirectories = details.getByRole('list', { name: '项目目录', exact: true });
  await sidebarDirectories.getByRole('img', { name: '5 处未提交改动', exact: true }).waitFor();
  await sidebarDirectories.getByRole('img', { name: '3 处未提交改动', exact: true }).waitFor();
  assert.deepEqual(gitRequests.map(({ path, deviceId }) => `${deviceId}:${path}`).sort(),
    ['local:/work/web', 'remote:/work/engine'], 'the sidebar reads Git on each directory’s device');
  const localDir = sidebarDirectories.getByRole('listitem').filter({ hasText: '/work/web' });
  const remoteDir = sidebarDirectories.getByRole('listitem').filter({ hasText: '/work/engine' });
  await localDir.getByRole('img', { name: '主目录', exact: true }).waitFor();
  await remoteDir.getByText('开发机', { exact: true }).waitFor();
  await remoteDir.getByText('feature/engine', { exact: true }).waitFor();
  await remoteDir.getByRole('img', { name: '在线', exact: true }).waitFor();
  assert.equal(await details.getByText(/个目录/).count(), 0, 'the header only shows the session count');
  const sidebarCard = page.locator('.project-details-popper').filter({ has: details });
  await waitForMenuPaint(sidebarCard);
  const [titleBox, countBox, listBox] = await Promise.all([projectTitle.boundingBox(), sessionCount.boundingBox(), sidebarDirectories.boundingBox()]);
  assert.ok(titleBox && countBox && listBox);
  assert.ok(titleBox.x + titleBox.width < countBox.x && countBox.y + countBox.height <= listBox.y);
  assert.ok(Math.abs((titleBox.y + titleBox.height / 2) - (countBox.y + countBox.height / 2)) <= 1,
    'project name and session count share one heading row');
  const sidebarCardRadius = await sidebarCard.evaluate(card => getComputedStyle(card).borderTopLeftRadius);
  assert.deepEqual(await binding(), beforeHover);
  if (artifacts) {
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme('dark'));
    await sidebarCard.screenshot({ path: `${artifacts}/project-details-dark.png` });
  }
  await page.mouse.move(1100, 600);
  await detailsTrigger.blur();
  await details.waitFor({ state: 'hidden' });
  await detailsTrigger.focus();
  await details.waitFor();
  assert.deepEqual(await binding(), beforeHover);
  await page.getByTestId('btn-new-session').focus();
  await details.waitFor({ state: 'hidden' });
  await selectProject('测试项目');
  async function expectHomePrimary(id, path, device) {
    const current = await binding();
    assert.deepEqual({ id: current.active, path: current.path, device: current.device }, { id, path, device });
    assert.equal(await directoryTrigger().count(), 0, 'home project selection exposes no independent directory chooser');
    assert.equal(await gitBadge().count(), 0, 'the home composer has no Git badge');
    assert.equal(await details.count(), 0, 'closing the sidebar card removes its Git readers');
  }
  await expectHomePrimary('web', '/work/web', 'local');

  // The compact home configuration row sits above the bordered input card.
  const homeComposer = page.locator('.home-view .home-composer');
  const originalTheme = await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').theme);
  const homeLayouts = [];
  try {
    for (const theme of ['light', 'dark']) for (const width of [1200, 380]) {
      await page.setViewportSize({ width, height: width === 380 ? 740 : 850 });
      await page.evaluate(theme => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme(theme), theme);
      await page.mouse.move(0, 0);
      await projectTrigger().blur();
      const facts = await composerStatusPlacementChecks(homeComposer, 'above', { workspace: false, ring: false });
      const entry = await homeComposer.evaluate(root => {
        const card = root.querySelector('.chat-input-shell');
        const rect = element => {
          const r = element.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          barVariant: root.querySelector('.device-workspace-bar')?.classList.contains('device-workspace-bar--entry'),
          dividerCount: root.querySelectorAll('.dw-chip-divider').length,
          innerStatusCount: card.querySelectorAll('.chat-status-bar').length,
          minHeight: getComputedStyle(card.querySelector('.cm-content')).minHeight,
          coarsePointer: matchMedia('(pointer: coarse)').matches,
          rootFontSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
          buttons: [...root.querySelectorAll('.engine-chip, .dw-project-chip, .dw-directory-chip')].map(button => {
            const css = getComputedStyle(button);
            return { ...rect(button), text: button.querySelector('.engine-chip-label, .dw-chip-label')?.textContent.trim(),
              engine: button.classList.contains('engine-chip'), insideCard: card.contains(button),
              iconCount: button.querySelectorAll('.dw-chip-icon svg').length,
              caretCount: button.querySelectorAll('.dw-caret svg').length,
              fontSize: parseFloat(css.fontSize), background: css.backgroundColor, shadow: css.boxShadow,
              borders: [css.borderTopWidth, css.borderRightWidth, css.borderBottomWidth, css.borderLeftWidth],
              open: button.classList.contains('open') };
          }),
        };
      });
      const detail = JSON.stringify({ theme, width, facts, entry });
      assert.equal(entry.barVariant, true, detail);
      assert.equal(entry.dividerCount, 0, 'home text entries have no project/workspace divider');
      assert.equal(entry.innerStatusCount, 0, 'the home input card contains no configuration header or separator');
      assert.equal(entry.minHeight, '64px', `large home editor uses the compact 64px minimum: ${detail}`);
      assert.deepEqual(entry.buttons.map(button => button.engine), [true, false], detail);
      const [engineButton, projectButton] = entry.buttons;
      const entryHeight = entry.coarsePointer ? 44 : 32;
      const maxEntryFontSize = entry.rootFontSize * 0.8125 + 0.01;
      assert.ok(engineButton.text, `the Engine chooser has an accessible visible label: ${detail}`);
      assert.deepEqual(entry.buttons.slice(1).map(button => button.text), ['测试项目'], detail);
      for (const button of entry.buttons) {
        assert.equal(button.insideCard, false, detail);
        assert.equal(button.iconCount, 1, `each entry has its own visible identity icon: ${detail}`);
        assert.equal(button.caretCount, 1, `each entry retains its dropdown arrow: ${detail}`);
        assert.equal(button.open, false, detail);
        assert.equal(button.background, 'rgba(0, 0, 0, 0)', detail);
        assert.equal(button.shadow, 'none', detail);
        assert.deepEqual(button.borders, ['0px', '0px', '0px', '0px'], detail);
        assert.ok(button.width > 0 && button.bottom <= facts.card.top, detail);
        assert.equal(button.height, entryHeight, `entry buttons use the compact desktop size or the existing touch target: ${detail}`);
        assert.ok(button.fontSize > 0 && button.fontSize <= maxEntryFontSize, detail);
        assert.equal(button.fontSize, projectButton.fontSize, detail);
        assert.ok(button.left >= facts.bar.left - 1 && button.right <= facts.bar.right + 1, detail);
        if (width === 1200) assert.ok(Math.abs(button.top - engineButton.top) <= 1, `the two entry controls share one row: ${detail}`);
      }
      homeLayouts.push({ theme, width, card: facts.card, bar: facts.bar, ...entry });
      if (artifacts) await page.screenshot({ path: `${artifacts}/home-composer-above-${theme}-${width}.png`, fullPage: false });
      await expectHomePrimary('web', '/work/web', 'local');
    }
  } finally {
    await page.setViewportSize({ width: 1200, height: 850 });
    await page.evaluate(theme => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme(theme), originalTheme);
  }

  // Native Enter/Space and Escape preserve the existing project/workspace selection behavior.
  const beforeEntryKeys = await binding();
  await projectTrigger().focus();
  await page.keyboard.press('Enter');
  await projectMenu.waitFor({ state: 'visible' });
  await menuSelectionChecks(projectMenu);
  assert.equal(await projectTrigger().evaluate(button => button.classList.contains('open')), true);
  if (artifacts) await page.screenshot({ path: `${artifacts}/home-project-menu-whole-row-dark.png`, fullPage: false });
  await projectMenu.getByRole('button', { name: /^测试项目 2 个目录$/ }).focus();
  await page.keyboard.press('Enter');
  await projectMenu.waitFor({ state: 'hidden' });
  assert.deepEqual(await binding(), beforeEntryKeys);
  await projectTrigger().focus();
  await page.keyboard.press('Space');
  await projectMenu.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await projectMenu.waitFor({ state: 'hidden' });
  assert.equal(await projectTrigger().evaluate(button => button === document.activeElement), true, 'Escape restores project trigger focus');
  await expectHomePrimary('web', '/work/web', 'local');
  assert.deepEqual(await binding(), beforeEntryKeys, 'keyboard project selection restores the same primary workspace and device');
  console.log('PASS compact home project controls above the composer in light/dark at 1200/380px, 64px editor, keyboard selection/Escape focus and implicit primary directory', JSON.stringify(homeLayouts));

  // No project fills every pixel to the right of the independent device chooser.
  for (const width of [1200, 380]) {
    await page.setViewportSize({ width, height: 850 });
    await projectTrigger().click();
    await waitForMenuPaint(projectMenu);
    const row = projectMenu.locator('.dw-standalone-row');
    const hit = await row.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const button = element.querySelector('.dw-standalone-choice');
      const target = button.getBoundingClientRect();
      const x = bounds.right - 3, y = bounds.top + bounds.height / 2;
      return { x, y, rowRight: bounds.right, buttonRight: target.right,
        isChoice: button.contains(document.elementFromPoint(x, y)) };
    });
    assert.ok(Math.abs(hit.rowRight - hit.buttonRight) <= 1, 'No project button reaches the row’s right edge');
    assert.equal(hit.isChoice, true, 'right-side whitespace belongs to the No project button');
    await page.mouse.click(hit.x, hit.y);
    await projectMenu.waitFor({ state: 'hidden' });
    assert.equal((await binding()).project, null, 'the right edge actually selects No project');
    assert.deepEqual((await binding()).workspaces, []);
    await selectProject('测试项目');
    await expectHomePrimary('web', '/work/web', 'local');
  }
  await page.setViewportSize({ width: 1200, height: 850 });

  // The no-project device name behaves as a stable-width dropdown rather than a link.
  await projectTrigger().click();
  const standaloneDevice = projectMenu.getByRole('button', { name: /^选择设备：/ });
  await standaloneDevice.waitFor();
  const deviceMenu = page.getByRole('dialog', { name: '选择设备', exact: true });
  const deviceEntryFacts = () => standaloneDevice.evaluate(button => {
    const visible = element => {
      if (!element) return false;
      const css = getComputedStyle(element), rect = element.getBoundingClientRect();
      return css.display !== 'none' && css.visibility !== 'hidden' && Number(css.opacity) > 0 && rect.width > 0 && rect.height > 0;
    };
    const css = getComputedStyle(button);
    const probe = document.createElement('span');
    probe.style.color = 'var(--color-primary)';
    button.append(probe);
    const primaryColor = getComputedStyle(probe).color;
    probe.remove();
    return { width: button.getBoundingClientRect().width, textDecoration: css.textDecorationLine,
      color: css.color, primaryColor,
      dot: visible(button.querySelector('.dw-status-dot')), caret: visible(button.querySelector('.dw-caret')),
      open: button.classList.contains('open') };
  });
  const waitForDeviceIndicators = (dot, caret) => page.waitForFunction(({ dot, caret }) => {
    const button = document.querySelector('.dw-standalone-device');
    const opacity = element => {
      if (!element) return 0;
      const css = getComputedStyle(element), rect = element.getBoundingClientRect();
      return css.display !== 'none' && css.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 ? Number(css.opacity) : 0;
    };
    const dotOpacity = opacity(button?.querySelector('.dw-status-dot'));
    const caretOpacity = opacity(button?.querySelector('.dw-caret'));
    return (dot ? dotOpacity > 0 : dotOpacity === 0) && (caret ? caretOpacity > 0 : caretOpacity === 0);
  }, { dot, caret });
  await page.mouse.move(0, 0);
  await standaloneDevice.blur();
  await waitForDeviceIndicators(true, false);
  const restingDevice = await deviceEntryFacts();
  assert.equal(restingDevice.dot, true, JSON.stringify(restingDevice));
  assert.equal(restingDevice.caret, false, JSON.stringify(restingDevice));
  assert.equal(restingDevice.textDecoration, 'none', 'device name is plain text without an underline');
  assert.notEqual(restingDevice.color, restingDevice.primaryColor, 'device name does not use the blue link accent');
  await standaloneDevice.hover();
  await waitForDeviceIndicators(false, true);
  const hoveredDevice = await deviceEntryFacts();
  assert.equal(hoveredDevice.dot, false, JSON.stringify(hoveredDevice));
  assert.equal(hoveredDevice.caret, true, JSON.stringify(hoveredDevice));
  assert.ok(Math.abs(hoveredDevice.width - restingDevice.width) <= 0.5, 'hover does not change the device entry width');
  await page.mouse.move(0, 0);
  await standaloneDevice.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await standaloneDevice.evaluate(button => button === document.activeElement && button.matches(':focus-visible')), true, 'real keyboard traversal focuses the device trigger');
  await waitForDeviceIndicators(false, true);
  const focusedDevice = await deviceEntryFacts();
  assert.equal(focusedDevice.dot, false, JSON.stringify(focusedDevice));
  assert.equal(focusedDevice.caret, true, JSON.stringify(focusedDevice));
  assert.ok(Math.abs(focusedDevice.width - restingDevice.width) <= 0.5, 'keyboard focus does not change the device entry width');
  await page.keyboard.press('Enter');
  await deviceMenu.waitFor({ state: 'visible' });
  await menuSelectionChecks(deviceMenu, { devices: true });
  const openedDevice = await deviceEntryFacts();
  assert.equal(openedDevice.open, true);
  assert.equal(openedDevice.dot, false, JSON.stringify(openedDevice));
  assert.equal(openedDevice.caret, true, JSON.stringify(openedDevice));
  assert.ok(Math.abs(openedDevice.width - restingDevice.width) <= 0.5, 'opening does not change the device entry width');
  const standaloneGap = await projectMenu.locator('.dw-standalone-row').evaluate(row => row.querySelector('.dw-standalone-choice').getBoundingClientRect().left - row.querySelector('.dw-standalone-device').getBoundingClientRect().right);
  assert.ok(standaloneGap >= -1 && standaloneGap <= 12, 'short device names and No project remain adjacent instead of splitting across the row');
  if (artifacts) await page.screenshot({ path: `${artifacts}/home-standalone-device-menu.png`, fullPage: false });
  await deviceMenu.getByRole('button', { name: /^开发机(?:\s|$)/ }).click();
  await projectMenu.waitFor({ state: 'hidden' });
  await deviceMenu.waitFor({ state: 'hidden' });
  assert.equal((await binding()).device, 'remote');
  assert.equal((await binding()).project, null);
  assert.deepEqual((await binding()).workspaces, [], 'device switching selects a standalone workspace');
  assert.equal(await directoryTrigger().count(), 0, 'standalone home has no registered directory entry');
  await projectTrigger().click();
  await menuSelectionChecks(projectMenu);
  await standaloneDevice.click();
  await deviceMenu.waitFor({ state: 'visible' });
  await menuSelectionChecks(deviceMenu, { devices: true });
  assert.equal(await deviceMenu.getByRole('button', { name: /^开发机(?:\s|$)/ }).getAttribute('aria-pressed'), 'true');
  await deviceMenu.getByRole('button', { name: /^本机(?:\s|$)/ }).focus();
  await page.keyboard.press('Space');
  await projectMenu.waitFor({ state: 'hidden' });
  assert.equal((await binding()).device, 'local', 'keyboard activation switches the standalone device');
  await selectProject('测试项目');
  await expectHomePrimary('web', '/work/web', 'local');
  console.log('PASS project/device active/aria-pressed selection without Check; standalone device resting dot, hover/focus/open caret, stable width, mouse/keyboard switching', JSON.stringify({ restingDevice, hoveredDevice, focusedDevice, openedDevice }));

  // Compact identity tags keep real offline facts instead of presenting every device as enabled.
  remoteOnline = false;
  try {
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').refreshDeviceStatus({ force: true }));
    await expectHomePrimary('web', '/work/web', 'local');
    await projectTrigger().click();
    await standaloneDevice.click();
    const offlineDevice = deviceMenu.getByRole('button', { name: /^开发机/ });
    await offlineDevice.waitFor();
    assert.equal(await offlineDevice.isDisabled(), true, 'offline device cannot be selected');
    await offlineDevice.locator('.dw-status-dot.dot-offline').waitFor({ state: 'visible' });
    assert.equal(await deviceMenu.locator('.dw-check').count(), 0);
    assert.doesNotMatch(await offlineDevice.innerText(), /已启用/);
    assert.equal((await binding()).device, 'local', 'observing an offline device does not switch the selected device');
    if (artifacts) await page.screenshot({ path: `${artifacts}/home-device-menu-offline.png`, fullPage: false });
  } finally {
    remoteOnline = true;
    if (await projectTrigger().evaluate(button => button.classList.contains('open'))) await projectTrigger().click();
    await projectMenu.waitFor({ state: 'hidden' });
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').refreshDeviceStatus({ force: true }));
  }

  if (!process.env.WORKSPACE_MENU_ONLY) {
  // Primary selection persists as explicit sort_order and cancellation never changes the catalog.
  const primaryEditor = await openEditor();
  const primaryBeforeCancel = projects[0].workspaces.map(item => ({ id: item.id, sort_order: item.sort_order }));
  const writesBeforeCancel = workspaceWrites.length;
  const editorTheme = await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').theme);
  const editorPointer = await page.context().newCDPSession(page);
  await editorPointer.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  try {
    for (const theme of ['light', 'dark']) for (const width of [1200, 380]) {
      await page.setViewportSize({ width, height: width === 380 ? 740 : 850 });
      await page.evaluate(theme => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme(theme), theme);
      await compactEditorChecks(primaryEditor, theme, width);
    }
  } finally {
    await page.setViewportSize({ width: 1200, height: 850 });
    await page.evaluate(theme => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme(theme), editorTheme);
    await editorPointer.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await editorPointer.detach();
  }
  await editorRow(primaryEditor, 2).hover();
  await editorRow(primaryEditor, 2).getByRole('button', { name: '设为主目录', exact: true }).click();
  await primaryEditor.getByRole('button', { name: '取消', exact: true }).click();
  await primaryEditor.waitFor({ state: 'hidden' });
  assert.deepEqual(projects[0].workspaces.map(item => ({ id: item.id, sort_order: item.sort_order })), primaryBeforeCancel, 'canceling primary selection does not change order');
  assert.equal(workspaceWrites.length, writesBeforeCancel, 'canceling primary selection sends no workspace writes');
  const primarySavedEditor = await openEditor();
  await expectWorkspacePath(primarySavedEditor, 1, '/work/web');
  await editorRow(primarySavedEditor, 2).hover();
  await editorRow(primarySavedEditor, 2).getByRole('button', { name: '设为主目录', exact: true }).click();
  await expectWorkspacePath(primarySavedEditor, 1, '/work/web');
  await expectWorkspacePath(primarySavedEditor, 2, '/work/engine');
  await editorRow(primarySavedEditor, 2).getByRole('img', { name: '主目录', exact: true }).waitFor();
  assert.deepEqual(await primarySavedEditor.getByRole('textbox', { name: /^工作区名称 / }).evaluateAll(inputs => inputs.map(input => input.value)), ['网页', '引擎'], 'setting a primary keeps the clicked row in its original visible position');
  assert.equal(await editorRow(primarySavedEditor, 1).getByRole('button', { name: '设为主目录', exact: true }).count(), 1);
  if (artifacts) {
    await primarySavedEditor.locator('.el-dialog').screenshot({ path: `${artifacts}/project-edit-primary-dark.png` });
    if (process.env.WORKSPACE_EDITOR_PREVIEW_ONLY) {
      await primarySavedEditor.getByRole('button', { name: '取消', exact: true }).click();
      console.log('PASS project editor screenshot preview; persistence and full editor flow deliberately deferred');
      await browser.close();
      process.exit(0);
    }
  }
  await saveEditor(primarySavedEditor);
  assert.equal((await binding()).active, 'engine', 'an explicit new primary applies immediately to home');
  assert.equal(orderedProject(projects[0]).workspaces[0].id, 'engine');
  assert.ok(projects[0].workspaces.find(item => item.id === 'engine').sort_order < projects[0].workspaces.find(item => item.id === 'web').sort_order);
  const primaryReopened = await openEditor();
  await expectWorkspacePath(primaryReopened, 1, '/work/engine');
  await editorRow(primaryReopened, 1).getByRole('img', { name: '主目录', exact: true }).waitFor();
  // Restore web as primary before the existing rename/path and picker-memory regression flow.
  await editorRow(primaryReopened, 2).hover();
  await editorRow(primaryReopened, 2).getByRole('button', { name: '设为主目录', exact: true }).click();
  await editorRow(primaryReopened, 2).getByRole('img', { name: '主目录', exact: true }).waitFor();
  await expectWorkspacePath(primaryReopened, 1, '/work/engine');
  await expectWorkspacePath(primaryReopened, 2, '/work/web');
  await saveEditor(primaryReopened);
  assert.equal((await binding()).active, 'web');
  assert.equal(orderedProject(projects[0]).workspaces[0].id, 'web');

  // Save a directory path, project name and workspace name in the real editor.
  const editor = await openEditor();
  await editor.getByRole('textbox', { name: '项目名称', exact: true }).fill('重命名项目');
  await editor.getByRole('textbox', { name: '工作区名称 1', exact: true }).fill('客户端');
  await editor.getByRole('button', { name: '更换目录 1', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '选择工作目录', exact: true });
  await picker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'web', exact: true }).waitFor().catch(async error => { console.error({ picker: await picker.innerText(), errors, unexpected }); throw error; });
  await page.waitForFunction(() => document.querySelector('input[placeholder="目录路径"]')?.value === '/work/web');
  await picker.getByPlaceholder('目录路径').fill('/work/web-renamed');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === '/work/web-renamed'),
    picker.getByPlaceholder('目录路径').press('Enter'),
  ]);
  await picker.getByRole('button', { name: '使用当前文件夹', exact: true }).click();
  await picker.waitFor({ state: 'hidden' });
  await expectWorkspacePath(editor, 1, '/work/web-renamed');
  if (artifacts) {
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme('dark'));
    await editor.locator('.el-dialog').screenshot({ path: `${artifacts}/project-edit-dark.png` });
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme('light'));
    await editor.locator('.el-dialog').screenshot({ path: `${artifacts}/project-edit-light.png` });
    await page.setViewportSize({ width: 380, height: 740 });
    const bounds = await editor.locator('.el-dialog').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 380, 'project dialog must fit a narrow screen');
    await editor.locator('.el-dialog').screenshot({ path: `${artifacts}/project-edit-narrow.png` });
    await page.setViewportSize({ width: 1200, height: 850 });
  }
  await saveEditor(editor);
  await projectTrigger().filter({ hasText: '重命名项目' }).waitFor();
  await expectHomePrimary('web', '/work/web-renamed', 'local');
  assert.equal((await binding()).workspaces[0].name, '客户端');

  // Alias-only edits must also update the binding sent to the engine.
  const renameEditor = await openEditor();
  await renameEditor.getByRole('textbox', { name: '工作区名称 1', exact: true }).fill('新版客户端');
  await saveEditor(renameEditor);
  await expectHomePrimary('web', '/work/web-renamed', 'local');
  assert.equal((await binding()).workspaces[0].name, '新版客户端');

  // The sidebar uses the shared create dialog, with validation, retry and safe removal.
  await page.getByTestId('btn-add-project').click();
  const create = page.getByRole('dialog', { name: '新建项目', exact: true });
  await create.waitFor();
  await create.getByRole('button', { name: '创建项目', exact: true }).click();
  await create.getByRole('alert').filter({ hasText: '至少需要一个工作目录' }).waitFor();
  await create.getByRole('textbox', { name: '项目名称', exact: true }).fill('新项目');
  await create.getByRole('button', { name: '添加工作目录', exact: true }).click();
  const createPicker = page.getByRole('dialog', { name: '选择工作目录', exact: true });
  await createPicker.waitFor();
  const locations = createPicker.getByRole('navigation', { name: '浏览位置', exact: true });
  await locations.getByRole('button', { name: '用户目录', exact: true }).waitFor();
  await locations.getByRole('button', { name: '下载', exact: true }).waitFor();
  await locations.getByRole('button', { name: '文稿', exact: true }).waitFor();
  const divider = createPicker.getByRole('separator', { name: '调整左右栏宽度' });
  await divider.hover();
  const originalDivider = await divider.boundingBox();
  await page.mouse.move(originalDivider.x + originalDivider.width / 2, originalDivider.y + 80);
  await page.mouse.down();
  await page.mouse.move(originalDivider.x + 62, originalDivider.y + 80, { steps: 8 });
  await page.mouse.up();
  const resizedDivider = await divider.boundingBox();
  assert.ok(resizedDivider.x > originalDivider.x + 40, 'sidebar width must be draggable');

  // Release the device bootstrap only after a real user has typed a different path.
  let startRemoteBootstrap, releaseRemoteBootstrap;
  const remoteBootstrapStarted = new Promise(resolve => { startRemoteBootstrap = resolve; });
  const remoteBootstrapResponse = new Promise(resolve => { releaseRemoteBootstrap = resolve; });
  remoteBootstrapGate = { started: startRemoteBootstrap, gate: remoteBootstrapResponse };
  await createPicker.getByRole('button', { name: /^选择设备：/ }).click();
  await page.getByRole('menuitem', { name: '开发机', exact: true }).click();
  await remoteBootstrapStarted;
  await createPicker.getByRole('button', { name: '选择设备：开发机', exact: true }).waitFor();
  await createPicker.getByPlaceholder('目录路径').fill('/work/remote-remembered');
  assert.equal(await createPicker.getByRole('button', { name: '使用当前文件夹', exact: true }).isDisabled(), true);
  releaseRemoteBootstrap();
  await createPicker.getByRole('button', { name: 'bootstrap-remote-fact', exact: true }).waitFor();
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/remote-remembered', 'late bootstrap facts must not overwrite the newer typed path');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === '/work/remote-remembered'),
    createPicker.getByPlaceholder('目录路径').press('Enter'),
  ]);
  await page.waitForFunction(() => document.querySelector('input[aria-label="目录路径"]')?.value === '/work/remote-remembered');
  // Closing a picker invalidates its pending directory response before a fresh instance opens.
  holdClosedDirectory = true;
  await createPicker.getByPlaceholder('目录路径').fill('/work/closed-pending');
  await Promise.all([
    page.waitForRequest(request => request.url().endsWith('/files/list') && request.postDataJSON().path === '/work/closed-pending'),
    createPicker.getByPlaceholder('目录路径').press('Enter'),
  ]);
  await createPicker.getByRole('button', { name: '取消', exact: true }).click();
  await createPicker.waitFor({ state: 'hidden' });
  assert.equal(await create.getByRole('button', { name: /^移除目录 / }).count(), 0, 'cancel must not leave an empty directory row');
  await create.getByRole('button', { name: '添加工作目录', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('input[aria-label="目录路径"]')?.value === '/work/web-renamed');

  const closedResponse = page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === '/work/closed-pending');
  releaseClosedDirectory(); await (await closedResponse).finished();
  await page.waitForLoadState('networkidle');
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/web-renamed');
  assert.equal(await createPicker.getByRole('button', { name: 'closed-picker-fact', exact: true }).count(), 0);

  // A response from the previous device must not replace the new device's directory.
  holdLocalDirectory = true;
  await createPicker.getByPlaceholder('目录路径').fill('/work/delayed');
  await Promise.all([
    page.waitForRequest(request => request.url().endsWith('/files/list') && request.postDataJSON().path === '/work/delayed'),
    createPicker.getByPlaceholder('目录路径').press('Enter'),
  ]);
  // A newer Enter navigation wins even when an older bootstrap fails afterwards.
  let startObsoleteBootstrap, releaseObsoleteBootstrap;
  const obsoleteStarted = new Promise(resolve => { startObsoleteBootstrap = resolve; });
  const obsoleteGate = new Promise(resolve => { releaseObsoleteBootstrap = resolve; });
  remoteBootstrapGate = { started: startObsoleteBootstrap, gate: obsoleteGate, fail: true };
  await createPicker.getByRole('button', { name: /^选择设备：/ }).click();
  await page.getByRole('menuitem', { name: '开发机', exact: true }).click();
  await obsoleteStarted;
  await createPicker.getByPlaceholder('目录路径').fill('/work/navigation-wins');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === '/work/navigation-wins'),
    createPicker.getByPlaceholder('目录路径').press('Enter'),
  ]);
  await createPicker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'navigation-wins', exact: true }).waitFor();
  const obsoleteResponse = page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().deviceId === 'remote' && response.request().postDataJSON().path === '/work/remote-remembered');
  const staleResponse = page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === '/work/delayed');
  releaseObsoleteBootstrap(); releaseLocalDirectory();
  await (await obsoleteResponse).finished(); await (await staleResponse).finished();
  await page.waitForLoadState('networkidle');
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/navigation-wins');
  assert.equal(await createPicker.getByRole('alert').filter({ hasText: '过期引导目录加载失败' }).count(), 0);
  await createPicker.getByPlaceholder('目录路径').fill('/work/remote-remembered');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === '/work/remote-remembered'),
    createPicker.getByPlaceholder('目录路径').press('Enter'),
  ]);
  await createPicker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'remote-remembered', exact: true }).waitFor();
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/remote-remembered');
  assert.equal(await createPicker.getByRole('button', { name: 'stale-local', exact: true }).count(), 0);

  failDirectoryOnce = true;
  await createPicker.getByPlaceholder('目录路径').fill('/work/new-project');
  await createPicker.getByPlaceholder('目录路径').press('Enter');
  await createPicker.getByRole('alert').filter({ hasText: '模拟目录加载失败' }).waitFor();
  assert.equal(await createPicker.getByRole('button', { name: '使用当前文件夹', exact: true }).isDisabled(), true);
  await createPicker.getByRole('button', { name: '重新加载', exact: true }).click();
  const fileList = createPicker.getByRole('region', { name: '文件列表', exact: true });
  await fileList.getByRole('button', { name: 'src', exact: true }).waitFor();
  await fileList.getByRole('button', { name: 'src', exact: true }).click();
  await createPicker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'src', exact: true }).waitFor();
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/new-project/src');
  assert.equal(createdCount, 0, 'browsing never saves a project');
  assert.equal(await create.getByRole('button', { name: /^移除目录 / }).count(), 0, 'browsing does not confirm a directory');
  await createPicker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'new-project', exact: true }).click();
  // Native keyboard and touch activation use the same directory navigation.
  await fileList.getByRole('button', { name: 'src', exact: true }).focus();
  await page.keyboard.press('Enter');
  await fileList.getByRole('button', { name: 'components', exact: true }).waitFor();
  await createPicker.getByTitle('返回上级', { exact: true }).click();
  await fileList.getByRole('button', { name: 'assets', exact: true }).focus();
  await page.keyboard.press('Space');
  await createPicker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'assets', exact: true }).waitFor();
  assert.equal(await createPicker.getByRole('button', { name: '使用当前文件夹', exact: true }).isEnabled(), true, 'empty folders can be confirmed');
  await createPicker.getByTitle('返回上级', { exact: true }).click();
  await fileList.getByRole('button', { name: 'docs', exact: true }).tap();
  await createPicker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'docs', exact: true }).waitFor();
  await createPicker.getByTitle('返回上级', { exact: true }).click();
  const srcRequestsBefore = directoryRequests.filter(item => item.path === '/work/new-project/src').length;
  await fileList.getByRole('button', { name: 'src', exact: true }).dblclick();
  await fileList.getByRole('button', { name: 'components', exact: true }).waitFor();
  assert.equal(directoryRequests.filter(item => item.path === '/work/new-project/src').length, srcRequestsBefore + 1);
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/new-project/src');
  await createPicker.getByTitle('返回上级', { exact: true }).click();
  await fileList.getByRole('button', { name: 'src', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '收藏此目录', exact: true }).click();
  await locations.getByRole('button', { name: 'src', exact: true }).waitFor();
  await fileList.getByRole('button', { name: 'src', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制路径', exact: true }).click();
  await page.waitForFunction(() => window.__copiedPath === '/work/new-project/src');
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/new-project', 'right-click target is not the confirmation target');

  await createPicker.getByRole('button', { name: '分栏', exact: true }).click();
  const parentColumn = createPicker.getByRole('group', { name: '目录列：/work/new-project', exact: true });
  await parentColumn.getByRole('button', { name: 'src', exact: true }).click();
  const childColumn = createPicker.getByRole('group', { name: '目录列：/work/new-project/src', exact: true });
  await childColumn.getByRole('button', { name: 'components', exact: true }).waitFor();
  assert.equal(await parentColumn.getByRole('button', { name: 'src', exact: true }).getAttribute('aria-pressed'), 'true');
  // An earlier-column menu must not change the current directory or confirmation.
  await parentColumn.getByRole('button', { name: 'src', exact: true }).click({ button: 'right' });
  assert.equal(await createPicker.getByPlaceholder('目录路径').inputValue(), '/work/new-project/src');
  const refreshed = page.waitForResponse(response => response.url().endsWith('/files/list'));
  await page.getByRole('menuitem', { name: '刷新', exact: true }).click();
  const refreshResponse = await refreshed;
  assert.equal(refreshResponse.request().postDataJSON().path, '/work/new-project/src');
  await refreshResponse.finished();
  await page.waitForFunction(() => document.querySelector('input[aria-label="目录路径"]')?.value === '/work/new-project/src');
  await createPicker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: 'new-project', exact: true }).click();
  await parentColumn.getByRole('button', { name: 'src', exact: true }).click();
  await childColumn.getByRole('button', { name: 'components', exact: true }).waitFor();

  const columnDivider = fileList.getByRole('separator', { name: '调整左右栏宽度' });
  await columnDivider.hover();
  const columnBox = await columnDivider.boundingBox();
  const columnWidthBefore = (await parentColumn.boundingBox()).width;
  await page.mouse.move(columnBox.x + columnBox.width / 2, columnBox.y + columnBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(columnBox.x + 42, columnBox.y + columnBox.height / 2, { steps: 6 });
  await page.mouse.up();
  const resizedColumnWidth = (await parentColumn.boundingBox()).width;
  console.log('Column resize geometry', { columnBox, columnWidthBefore, resizedColumnWidth });
  assert.ok(resizedColumnWidth > columnWidthBefore + 20, 'each directory column must be resizable');

  if (artifacts) await createPicker.locator('.el-dialog').screenshot({ path: `${artifacts}/file-picker-columns.png` });
  await createPicker.getByRole('navigation', { name: '目录导航', exact: true }).getByRole('button', { name: 'new-project', exact: true }).click();
  await createPicker.getByRole('button', { name: '下钻', exact: true }).click();
  await fileList.getByRole('button', { name: 'src', exact: true }).waitFor();

  if (artifacts) {
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme('dark'));
    await createPicker.locator('.el-dialog').screenshot({ path: `${artifacts}/file-picker-dark.png` });
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').setTheme('light'));
    await createPicker.locator('.el-dialog').screenshot({ path: `${artifacts}/file-picker-light.png` });
  }
  await createPicker.getByRole('button', { name: '分栏', exact: true }).click();
  await page.evaluate(async () => (await import('/src/composables/useLocale.ts')).setLocale('en'));
  await page.getByRole('button', { name: 'Use current folder', exact: true }).waitFor();
  await page.evaluate(async () => (await import('/src/composables/useLocale.ts')).setLocale('zh-CN'));
  await createPicker.getByRole('button', { name: '使用当前文件夹', exact: true }).click();
  await createPicker.waitFor({ state: 'hidden' });
  assert.equal(await create.getByRole('textbox', { name: '工作区名称 1', exact: true }).inputValue(), 'new-project', 'new workspace basename is editable input text rather than only a placeholder');
  failCreate = true;
  await create.getByRole('button', { name: '创建项目', exact: true }).click();
  await create.getByRole('alert').filter({ hasText: '模拟保存失败' }).waitFor().catch(async error => {
    console.error({ createDialog: await create.innerText(), errors, unexpected, workspaceWrites, createdCount });
    if (artifacts) await page.screenshot({ path: `${artifacts}/project-create-retry-failure.png`, fullPage: false });
    throw error;
  });
  assert.equal(await create.getByRole('textbox', { name: '项目名称', exact: true }).inputValue(), '新项目');
  failCreate = false;
  await create.getByRole('button', { name: '创建项目', exact: true }).click();
  await create.waitFor({ state: 'hidden' });
  await projectTrigger().filter({ hasText: '新项目' }).waitFor();
  assert.equal(createdCount, 1);
  assert.equal((await binding()).path, '/work/new-project');
  assert.equal((await binding()).device, 'remote', 'device must be chosen inside the file picker');
  await projectTrigger().click();
  await projectMenu.getByRole('button', { name: '编辑项目：新项目', exact: true }).click();
  const singleEditor = page.getByRole('dialog', { name: '编辑项目', exact: true });
  assert.equal(await singleEditor.getByRole('region', { name: /^工作区 \d+$/ }).count(), 1);
  assert.equal(await singleEditor.getByRole('img', { name: '主目录', exact: true }).count(), 1, 'single workspace has one primary marker');
  assert.equal(await singleEditor.getByRole('button', { name: '设为主目录', exact: true }).count(), 0, 'single workspace omits set-primary action');
  assert.equal(await singleEditor.getByRole('button', { name: '移除目录 1', exact: true }).isEnabled(), true, 'the last workspace can be removed');
  const writesBeforeEmptyDraft = workspaceWrites.length;
  await singleEditor.getByRole('button', { name: '移除目录 1', exact: true }).click();
  assert.equal(await singleEditor.getByRole('region', { name: /^工作区 \d+$/ }).count(), 0);
  assert.equal(workspaceWrites.length, writesBeforeEmptyDraft, 'removal stays a local draft until Save');
  const gitBeforeEmptySave = gitRequests.length;
  await saveEditor(singleEditor);
  assert.equal(await gitBadge().count(), 0);
  assert.equal((await binding()).path, '', 'empty project clears the active directory binding');
  assert.deepEqual(gitRequests.slice(gitBeforeEmptySave), [], 'clearing the last directory never queries the old device-path mapping for Git status');
  assert.deepEqual(projects.find(item => item.id === 'created-project').workspaces, []);
  assert.equal(createdCount, 1, 'saving an empty project never creates another project');
  assert.deepEqual(removedProjects, [], 'emptying directories does not remove the project');
  await projectTrigger().click();
  await projectMenu.getByRole('button', { name: '编辑项目：新项目', exact: true }).click();
  const emptyEditor = page.getByRole('dialog', { name: '编辑项目', exact: true });
  assert.equal(await emptyEditor.getByRole('textbox', { name: '项目名称', exact: true }).inputValue(), '新项目');
  assert.equal(await emptyEditor.getByRole('region', { name: /^工作区 \d+$/ }).count(), 0, 'reopening preserves the saved empty project');
  if (artifacts) await emptyEditor.locator('.el-dialog').screenshot({ path: `${artifacts}/project-edit-empty.png` });
  await emptyEditor.getByRole('button', { name: '添加工作目录', exact: true }).click();
  const restorePicker = page.getByRole('dialog', { name: '选择工作目录', exact: true });
  const restoreFolder = restorePicker.getByRole('button', { name: '使用当前文件夹', exact: true });
  const remoteDeviceTrigger = restorePicker.getByRole('button', { name: '选择设备：开发机', exact: true });
  // Let the nested dialog and its initial directory finish opening before anchoring the device menu.
  await waitForMenuPaint(restorePicker);
  await restoreFolder.and(restorePicker.locator('button:enabled')).waitFor();
  if (!(await remoteDeviceTrigger.isVisible())) {
    await restorePicker.getByRole('button', { name: /^选择设备：/ }).click();
    await page.getByRole('menuitem', { name: '开发机', exact: true }).click();
  }
  await remoteDeviceTrigger.waitFor();
  await page.waitForFunction(() => document.querySelector('input[aria-label="目录路径"]')?.value === '/work/new-project');
  await restoreFolder.and(restorePicker.locator('button:enabled')).waitFor();
  await restorePicker.getByPlaceholder('目录路径').fill('/work/new-project');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === '/work/new-project'
      && response.request().postDataJSON().deviceId === 'remote'),
    restorePicker.getByPlaceholder('目录路径').press('Enter'),
  ]);
  await restoreFolder.click();
  await restorePicker.waitFor({ state: 'hidden' });
  assert.equal(await emptyEditor.getByRole('region', { name: /^工作区 \d+$/ }).count(), 1);
  assert.equal(await emptyEditor.getByRole('img', { name: '主目录', exact: true }).count(), 1);
  assert.equal(await emptyEditor.getByRole('button', { name: '设为主目录', exact: true }).count(), 0);
  await emptyEditor.getByRole('textbox', { name: '工作区名称 1', exact: true }).fill('恢复目录');
  await saveEditor(emptyEditor);
  const restoredProject = projects.find(item => item.id === 'created-project');
  assert.equal(restoredProject.workspaces.length, 1);
  assert.equal(restoredProject.workspaces[0].path, '/work/new-project');
  assert.equal(restoredProject.workspaces[0].name, '恢复目录');
  assert.equal(createdCount, 1);
  await expectHomePrimary(restoredProject.workspaces[0].id, '/work/new-project', 'remote');
  await projectTrigger().click();
  await projectMenu.getByRole('button', { name: '编辑项目：新项目', exact: true }).click();
  const removeEditor = page.getByRole('dialog', { name: '编辑项目', exact: true });
  assert.equal(await removeEditor.getByRole('textbox', { name: '工作区名称 1', exact: true }).inputValue(), '恢复目录', 'adding a directory to the empty project persists after reopening');
  console.log('PASS single workspace has no primary controls; remove last, save/reopen empty, add back and reopen without recreating or deleting project');
  await removeEditor.getByRole('button', { name: '移除项目', exact: true }).click();
  let confirmation = page.getByRole('dialog', { name: '移除项目', exact: true });
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  assert.deepEqual(removedProjects, []);
  await removeEditor.getByRole('button', { name: '移除项目', exact: true }).click();
  confirmation = page.getByRole('dialog', { name: '移除项目', exact: true });
  await confirmation.getByRole('button', { name: '移除', exact: true }).click();
  await removeEditor.waitFor({ state: 'hidden' });
  assert.deepEqual(removedProjects, ['created-project']);
  await selectProject('重命名项目');

  // Return to the homepage without reloading the browser or replacing Pinia.
  await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({ name: 'settings-models' }));
  await page.getByRole('heading', { name: '模型', exact: true }).waitFor().catch(async error => {
    console.error({ routeReentryUrl: page.url(), pageText: await page.locator('body').innerText(), errors, unexpected,
      locale: await page.evaluate(async () => ({ html: document.documentElement.lang, active: (await import('/src/composables/useLocale.ts')).locale.value })),
      router: await page.evaluate(async () => {
        const app = document.querySelector('#app').__vue_app__;
        const imported = await import('/src/router/index.ts');
        const layout = document.querySelector('.settings-page')?.__vueParentComponent;
        return { appRoute: app.config.globalProperties.$router.currentRoute.value.name,
          importedRoute: imported.router.currentRoute.value.name, sameRouter: imported.router === app.config.globalProperties.$router,
          layoutTab: layout?.setupState?.settingsTab,
          routerModules: performance.getEntriesByType('resource').map(entry => entry.name).filter(name => /\/router(?:\/index.ts|[?])/.test(name)) };
      }) });
    if (artifacts) await page.screenshot({ path: `${artifacts}/settings-route-reentry-failure.png`, fullPage: false });
    throw error;
  });
  await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({ name: 'home' }));
  await projectTrigger().waitFor();
  await selectProject('重命名项目');
  const restored = await binding();
  assert.equal(restored.path, '/work/web-renamed', 'edited project must remain selectable after returning home');
  assert.equal(restored.active, 'web');
  await expectHomePrimary('web', '/work/web-renamed', 'local');

  // The home draft can retain an earlier project catalog. Clicking the same project
  // must apply its current directory set even when the chip already shows its name.
  const fullProjectDirectories = projects[0].workspaces;
  try {
    projects[0].workspaces = fullProjectDirectories.filter(item => item.id === 'web');
    await selectProject('重命名项目', 1);
    assert.equal((await binding()).workspaces.length, 1, 'the home draft starts with the earlier project catalog');
  } finally {
    projects[0].workspaces = fullProjectDirectories;
  }
  await selectProject('重命名项目', 2);
  const reselected = await binding();
  assert.equal(reselected.workspaces.length, 2, 'explicit project selection must apply its current directory set');
  await expectHomePrimary('web', '/work/web-renamed', 'local');
  await selectProject('其他项目');
  await expectHomePrimary('notes', '/work/notes', 'local');
  await selectProject('重命名项目');
  await expectHomePrimary('web', '/work/web-renamed', 'local');
  // Browse position survives closing the picker and a full page reload, separately per device.
  await page.goto(`${origin}/#/`);
  await page.reload();
  await projectTrigger().filter({ hasText: '重命名项目' }).waitFor();
  await page.getByTestId('btn-add-project').click();
  const memoryDialog = page.getByRole('dialog', { name: '新建项目', exact: true });
  await memoryDialog.getByRole('button', { name: '添加工作目录', exact: true }).click();
  const memoryPicker = page.getByRole('dialog', { name: '选择工作目录', exact: true });
  await memoryPicker.waitFor();
  if (!(await memoryPicker.getByRole('button', { name: '选择设备：本机', exact: true }).count())) {
    await memoryPicker.getByRole('button', { name: /^选择设备：/ }).click();
    await page.getByRole('menuitem', { name: /^本机\s*已启用$/ }).click();
  }
  assert.equal(await memoryPicker.getByRole('button', { name: '分栏', exact: true }).getAttribute('aria-pressed'), 'true');
  const restoredDivider = await memoryPicker.getByRole('separator', { name: '调整左右栏宽度' }).boundingBox();
  assert.ok(Math.abs(restoredDivider.x - resizedDivider.x) < 3, 'split width must survive reopening and reload');

  await page.waitForFunction(() => document.querySelector('input[aria-label="目录路径"]')?.value === '/work/web-renamed');
  await memoryPicker.getByRole('button', { name: /^选择设备：/ }).click();
  await page.getByRole('menuitem', { name: '开发机', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('input[aria-label="目录路径"]')?.value === '/work/new-project');
  const memoryLocations = memoryPicker.getByRole('navigation', { name: '浏览位置', exact: true });
  await memoryLocations.getByRole('button', { name: 'src', exact: true }).waitFor();
  const memoryFiles = memoryPicker.getByRole('region', { name: '文件列表', exact: true });
  const restoredParentColumn = memoryFiles.getByRole('group', { name: '目录列：/work/new-project', exact: true });
  await restoredParentColumn.getByRole('button', { name: 'src', exact: true }).click();
  await memoryFiles.getByRole('group', { name: '目录列：/work/new-project/src', exact: true }).waitFor();
  assert.ok(Math.abs((await restoredParentColumn.boundingBox()).width - resizedColumnWidth) < 3, 'directory column widths must survive reopening');

  await memoryLocations.getByRole('button', { name: 'src', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '新建文件夹', exact: true }).click();
  const mkdirPrompt = page.getByRole('dialog', { name: '新建文件夹', exact: true });
  await mkdirPrompt.getByRole('button', { name: '取消', exact: true }).click();
  await memoryLocations.getByRole('button', { name: 'src', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '取消收藏', exact: true }).click();
  assert.equal(await memoryLocations.getByRole('button', { name: 'src', exact: true }).count(), 0);
  assert.equal(await memoryLocations.getByText('最近打开', { exact: true }).count(), 0);
  await memoryLocations.getByRole('button', { name: '用户目录', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('input[aria-label="目录路径"]')?.value === '/home/remote');
  assert.equal(await memoryLocations.getByRole('button', { pressed: true }).count(), 1, 'only one sidebar location may be highlighted');
  await memoryPicker.getByRole('button', { name: '取消', exact: true }).click();
  await memoryDialog.getByRole('button', { name: '取消', exact: true }).click();

  // Use the persistent composer entry on narrow screens; the desktop sidebar unmounts when it collapses.
  await page.setViewportSize({ width: 380, height: 740 });
  await projectTrigger().click();
  await projectMenu.getByRole('button', { name: '新建项目', exact: true }).click();
  const narrowProject = page.getByRole('dialog', { name: '新建项目', exact: true });
  await narrowProject.getByRole('button', { name: '添加工作目录', exact: true }).click();
  const narrowPicker = page.getByRole('dialog', { name: '选择工作目录', exact: true });
  await narrowPicker.getByRole('button', { name: '下钻', exact: true }).click();
  await narrowPicker.getByPlaceholder('目录路径').fill('/work/new-project');
  await narrowPicker.getByPlaceholder('目录路径').press('Enter');
  const narrowFiles = narrowPicker.getByRole('region', { name: '文件列表', exact: true });
  await narrowFiles.getByRole('button', { name: 'src', exact: true }).click();
  await narrowFiles.getByRole('button', { name: 'components', exact: true }).waitFor();
  const bounds = await narrowPicker.locator('.el-dialog').boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 380, 'file picker must fit a narrow screen');
  if (artifacts) await narrowPicker.locator('.el-dialog').screenshot({ path: `${artifacts}/file-picker-narrow.png` });
  await narrowPicker.getByRole('button', { name: '使用当前文件夹', exact: true }).click();
  await narrowPicker.waitFor({ state: 'hidden' });
  await expectWorkspacePath(narrowProject, 1, '/work/new-project/src');
  assert.equal(await narrowProject.getByRole('img', { name: '主目录', exact: true }).count(), 1, 'a single newly added workspace is marked primary');
  assert.equal(await narrowProject.getByRole('button', { name: '设为主目录', exact: true }).count(), 0);
  await narrowProject.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(createdCount, 1, 'narrow-screen browsing and cancellation never save the project');

  // Edit the project through its sidebar while the existing conversation stays mounted.
  await page.setViewportSize({ width: 1200, height: 850 });
  const sessionProject = page.getByRole('button', { name: '查看项目详情：重命名项目', exact: true });
  await page.goto(`${origin}/#/chat/${projectSession.id}`);
  await sessionProject.waitFor();
  await waitForObservationSubscription(page, projectSession.id, 1, projectSession.agent_id);
  const composer = page.locator('.input-area');
  const sessionInput = composer.locator('.cm-content[contenteditable=true]');
  const sessionSend = composer.getByRole('button', { name: '发送 (Enter)', exact: true });
  const headerProject = page.getByRole('button', { name: '重命名项目', exact: true });
  const headerDirectories = page.getByRole('list', { name: '项目目录', exact: true });
  async function expectRetiredComposer() {
    assert.equal(await composer.getByRole('button', { name: /^切换当前目录：/ }).count(), 0);
    assert.equal(await composer.getByRole('button', { name: /^Git / }).count(), 0);
    assert.equal(await composer.locator('.device-workspace-bar, .git-chip').count(), 0);
  }
  async function expectProjectDetails({ keyboard = false, git = true } = {}) {
    const before = await binding(), sends = workspaceChats.length;
    await expectRetiredComposer();
    if (keyboard) await headerProject.focus();
    else await headerProject.hover();
    await headerDirectories.waitFor();
    const expected = orderedProject(projects[0]).workspaces;
    const rows = headerDirectories.getByRole('listitem');
    assert.equal(await rows.count(), expected.length, 'header lists the current project catalog');
    for (const [index, item] of expected.entries()) {
      const row = rows.nth(index);
      const name = row.getByText(item.name, { exact: true });
      const device = row.getByText(item.device_id === 'remote' ? '开发机' : localDeviceName, { exact: true });
      await name.waitFor();
      await device.waitFor();
      const deviceState = row.getByRole('img', { name: item.device_id === 'remote' ? '在线' : '已启用', exact: true });
      await deviceState.waitFor();
      await row.getByText(item.path, { exact: true }).waitFor();
      const primary = row.getByRole('img', { name: '主目录', exact: true });
      assert.equal(await primary.count(), index === 0 ? 1 : 0);
      assert.equal(await row.getByText('主目录', { exact: true }).count(), 0, 'only the folder icon identifies the primary directory');
      await expectAlignedRow(name, device, 'directory and device names');
      await expectAlignedRow(name, deviceState, 'directory name and status dot');
      await expectMatchingTextSize(name, device);
      if (git) {
        const branch = row.getByText(item.device_id === 'remote' ? 'feature/engine' : 'main', { exact: true });
        await branch.waitFor();
        const changes = row.getByRole('img', { name: `${item.device_id === 'remote' ? 5 : 3} 处未提交改动`, exact: true });
        assert.equal(await changes.innerText(), item.device_id === 'remote' ? '5' : '3');
        await expectAlignedRow(branch, changes, 'branch and uncommitted count', { adjacent: item.device_id !== 'remote' });
        await expectMatchingTextSize(branch, changes);
        const ahead = row.getByRole('img', { name: '领先 2 个提交', exact: true });
        const behind = row.getByRole('img', { name: '落后 1 个提交', exact: true });
        if (item.device_id === 'remote') {
          assert.equal(await ahead.innerText(), '2');
          assert.equal(await behind.innerText(), '1');
          await expectAlignedRow(branch, ahead, 'branch and ahead count', { adjacent: true });
          await expectAlignedRow(branch, behind, 'branch and behind count');
        } else {
          assert.equal(await ahead.count(), 0);
          assert.equal(await behind.count(), 0);
        }
      }
    }
    assert.deepEqual(await binding(), before, 'project inspection cannot change the execution binding');
    assert.equal(workspaceChats.length, sends, 'project inspection never sends a message');
    await page.mouse.move(0, 0);
    await sessionInput.focus();
    await headerDirectories.waitFor({ state: 'hidden' });
  }
  async function expectEngineDirectory(id, device, path) {
    await page.waitForFunction(({ id, device, path }) => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app');
      return store.currentWorkspaceId === id && store.currentDeviceId === device && store.currentWorkspace === path;
    }, { id, device, path });
  }
  async function sendProjectMessage(content, activeWorkspaceId) {
    const before = workspaceChats.length;
    const expected = workspaceEntries(orderedProject(projects[0]).workspaces);
    assert.equal(await sessionInput.innerText(), content);
    const [response] = await Promise.all([
      page.waitForResponse(item => new URL(item.url()).pathname === '/api/sessions/chat'
        && item.request().postDataJSON().content === content),
      sessionSend.click(),
    ]);
    assert.equal((await response.json()).status, 'delivered');
    assert.equal(workspaceChats.length, before + 1, 'one ordinary send makes exactly one request');
    const sent = workspaceChats.at(-1);
    assert.equal(sent.content, content);
    assert.ok(sent.request_id);
    assert.equal(sent.command, undefined);
    assert.equal(sent.runtime_overrides, undefined, 'workspace fields stay at the request top level');
    assert.equal(sent.active_workspace_id, activeWorkspaceId);
    assert.ok(Array.isArray(sent.workspaces), 'send top-level workspaces');
    assert.deepEqual(workspaceEntries(sent.workspaces), expected, 'send the entire current project catalog in order');
    await composer.getByTitle('请输入内容', { exact: true }).waitFor();
    return sent;
  }
  async function expectUnavailableBlocksSend(content) {
    const before = workspaceChats.length;
    await sessionInput.fill(content);
    await sessionInput.press('Enter');
    await page.locator('.el-message').filter({ hasText: /没有工作区|没有可用|不可用|离线|没有兼容/ }).first().waitFor();
    assert.equal(await sessionInput.innerText(), content, 'blocking send preserves the draft');
    assert.equal(workspaceChats.length, before, 'a project without available directories must not issue a chat request');
    await expectRetiredComposer();
  }
  async function editSessionProject() {
    await sessionProject.hover();
    await page.locator('.project-row').filter({ has: sessionProject }).getByTitle('更多', { exact: true }).click();
    await page.getByRole('menuitem', { name: '编辑项目', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '编辑项目', exact: true });
    await dialog.waitFor();
    return dialog;
  }
  async function selectProjectDirectory(path, deviceId, deviceName) {
    const confirmFolder = picker.getByRole('button', { name: '使用当前文件夹', exact: true });
    await waitForMenuPaint(picker);
    await confirmFolder.and(picker.locator('button:enabled')).waitFor();
    const switchDevice = picker.getByRole('button', { name: /^选择设备：/ });
    const expectedDevice = picker.getByRole('button', { name: `选择设备：${deviceName}`, exact: true });
    // Existing bookmarks keep their device, so only new entries expose a device selector.
    if (await switchDevice.isVisible() && !(await expectedDevice.isVisible())) {
      await switchDevice.click();
      await page.getByRole('menuitem', { name: new RegExp(`^${deviceName}`) }).click();
      await expectedDevice.waitFor();
    }
    const pathInput = picker.getByPlaceholder('目录路径');
    await pathInput.fill(path);
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/files/list') && response.request().postDataJSON().path === path
        && response.request().postDataJSON().deviceId === deviceId),
      pathInput.press('Enter'),
    ]);
    await picker.getByRole('navigation', { name: '目录导航' }).getByRole('button', { name: path.split('/').at(-1), exact: true }).waitFor();
    await confirmFolder.click();
    await picker.waitFor({ state: 'hidden' });
  }

  const webPath = '/work/web-renamed';
  const enginePath = '/work/engine';
  const handbookPath = '/work/handbook';
  await composer.getByRole('button', { name: '选择模型：fixture-model', exact: true }).waitFor();
  // Only the active location is present in the authorized session metadata before the engine declares a workspace.
  await expectEngineDirectory('engine', 'remote', enginePath);
  await headerProject.waitFor();
  assert.equal(await headerDirectories.count(), 0, 'project details start closed');
  const beforeHeaderGit = gitRequests.length;
  await expectProjectDetails();
  assert.deepEqual(gitRequests.slice(beforeHeaderGit).map(({ path, deviceId }) => `${deviceId}:${path}`).sort(), [`local:${webPath}`, `remote:${enginePath}`], 'hover reads Git for each project directory');
  await expectProjectDetails({ keyboard: true });
  const metadataMessage = '从已保存的会话目录继续对话';
  await sessionInput.fill(metadataMessage);
  const fromMetadata = await sendProjectMessage(metadataMessage, 'web');
  await confirmWorkspace(fromMetadata);
  await expectEngineDirectory('web', 'local', webPath);

  // Real engine docs switch between two existing directories without changing either path.
  const beforeEngineSwitchGit = gitRequests.length;
  await emitEngineWorkspace(engineWorkspace(fromMetadata.workspaces, 'web'));
  await expectEngineDirectory('web', 'local', webPath);
  await emitEngineWorkspace(engineWorkspace(fromMetadata.workspaces, 'engine'));
  await expectEngineDirectory('engine', 'remote', enginePath);
  await expectRetiredComposer();
  assert.equal(gitRequests.length, beforeEngineSwitchGit, 'closed header and retired composers do not request Git when the engine changes workspace');

  const projectDirectoriesBeforeSessionEdits = structuredClone(projects[0].workspaces);
  const addDirectoryEditor = await editSessionProject();
  await editorRow(addDirectoryEditor, 1).getByRole('textbox', { name: '工作区名称 1', exact: true }).fill('最新客户端');
  await addDirectoryEditor.getByRole('button', { name: '添加工作目录', exact: true }).click();
  await selectProjectDirectory(handbookPath, 'local', '本机');
  await editorRow(addDirectoryEditor, 3).getByRole('textbox', { name: '工作区名称 3', exact: true }).fill('操作手册');
  await saveEditor(addDirectoryEditor);
  await expectEngineDirectory('engine', 'remote', enginePath);
  await expectProjectDetails();
  const updatedCatalogMessage = '项目目录更新后继续对话';
  await sessionInput.fill(updatedCatalogMessage);
  const withLatestCatalog = await sendProjectMessage(updatedCatalogMessage, 'web');
  await expectEngineDirectory('engine', 'remote', enginePath);
  await confirmWorkspace(withLatestCatalog);
  await expectEngineDirectory('web', 'local', webPath);
  console.log('PASS refreshed project details and full current catalog; sending always selects the current project primary');

  // Change the primary and move that bookmark while the conversation remains mounted.
  const movedPath = '/work/relocated-agent';
  const moveDirectoryEditor = await editSessionProject();
  await expectWorkspacePath(moveDirectoryEditor, 2, enginePath);
  const movingRow = editorRow(moveDirectoryEditor, 2);
  await movingRow.hover();
  await movingRow.getByRole('button', { name: '更换目录 2', exact: true }).click();
  await selectProjectDirectory(movedPath, 'remote', '开发机');
  await movingRow.getByRole('button', { name: '设为主目录', exact: true }).click();
  await saveEditor(moveDirectoryEditor);
  assert.equal(orderedProject(projects[0]).workspaces[0].id, 'engine');
  assert.equal(projects[0].workspaces.find(item => item.id === 'engine').path, movedPath, 'fixture updated the same bookmark ID');
  await expectEngineDirectory('web', 'local', webPath);
  await expectProjectDetails();

  // An unavailable primary cannot be replaced with an available secondary directory.
  remoteEnabled = false;
  const movedMessage = '项目主目录路径修改后继续对话';
  try {
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').loadDevices());
    await expectUnavailableBlocksSend(movedMessage);
    await expectEngineDirectory('web', 'local', webPath);
  } finally {
    remoteEnabled = true;
    await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').loadDevices());
  }
  const moved = await sendProjectMessage(movedMessage, 'engine');
  await expectEngineDirectory('web', 'local', webPath);
  await confirmWorkspace(moved);
  await expectEngineDirectory('engine', 'remote', movedPath);

  // Removing the primary promotes the first remaining catalog entry.
  const removeDirectoryEditor = await editSessionProject();
  await expectWorkspacePath(removeDirectoryEditor, 1, movedPath);
  await editorRow(removeDirectoryEditor, 1).getByRole('button', { name: '移除目录 1', exact: true }).click();
  await saveEditor(removeDirectoryEditor);
  assert.ok(!projects[0].workspaces.some(item => item.id === 'engine'), 'fixture removed the primary bookmark');
  await expectEngineDirectory('engine', 'remote', movedPath);
  await expectProjectDetails({ keyboard: true });
  const removedMessage = '移除项目主目录后继续对话';
  await sessionInput.fill(removedMessage);
  const removed = await sendProjectMessage(removedMessage, 'web');
  await expectEngineDirectory('engine', 'remote', movedPath);
  await confirmWorkspace(removed);
  await expectEngineDirectory('web', 'local', webPath);
  const handbook = removed.workspaces.find(item => item.path === handbookPath);
  assert.ok(handbook, 'the sent workspace list includes the handbook');
  await emitEngineWorkspace(engineWorkspace(removed.workspaces, handbook.id));
  await expectEngineDirectory(handbook.id, 'local', handbookPath);

  assert.deepEqual(workspaceChats.map(item => item.content), [metadataMessage, updatedCatalogMessage, movedMessage, removedMessage]);
  console.log('PASS existing sessions send with the current primary after project reorder, move and removal, preserve engine context until confirmation, and refuse an unavailable primary even when a secondary is available');
  projects[0].workspaces = projectDirectoriesBeforeSessionEdits;
  await page.goto(`${origin}/#/`);
  }

  // Long translated device names cannot cover the independent No project click target.
  localDeviceName = 'An exceptionally long local development workstation for responsive menu regression';
  await page.reload();
  await page.locator('.home-view .dw-project-chip').waitFor();
  await page.evaluate(async () => {
    (await import('/src/composables/useLocale.ts')).setLocale('en');
    document.documentElement.style.fontSize = '24px';
  });
  const englishProjectTrigger = page.locator('.home-view .dw-project-chip');
  const englishProjectMenu = page.getByRole('dialog', { name: 'Choose project', exact: true });
  const longDevice = englishProjectMenu.locator('.dw-standalone-device');
  const noProject = englishProjectMenu.locator('.dw-standalone-choice');
  const longDeviceLayouts = [];
  try {
    for (const width of [320, 380]) {
      await page.setViewportSize({ width, height: 740 });
      await englishProjectTrigger.click();
      await englishProjectMenu.waitFor({ state: 'visible' });
      await waitForMenuPaint(englishProjectMenu);
      await longDevice.waitFor();
      assert.equal(await longDevice.locator('.dw-standalone-device-name').innerText(), localDeviceName);
      assert.match(await noProject.innerText(), /No project/);
      const layout = await englishProjectMenu.locator('.dw-standalone-row').evaluate(row => {
        const device = row.querySelector('.dw-standalone-device'), choice = row.querySelector('.dw-standalone-choice');
        const label = device.querySelector('.dw-standalone-device-name'), choiceLabel = choice.querySelector('.dw-option-name');
        const rect = element => {
          const r = element.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        return { row: rect(row), device: rect(device), choice: rect(choice), indicator: rect(device.querySelector('.dw-device-indicator')),
          choiceLabel: rect(choiceLabel), choiceClipped: choiceLabel.scrollWidth > choiceLabel.clientWidth + 1,
          deviceClipped: label.scrollWidth > label.clientWidth + 1, overflow: getComputedStyle(label).overflowX,
          ellipsis: getComputedStyle(label).textOverflow };
      });
      const detail = JSON.stringify({ width, layout });
      assert.ok(Math.min(layout.device.right, layout.choice.right) - Math.max(layout.device.left, layout.choice.left) <= 1 || Math.min(layout.device.bottom, layout.choice.bottom) - Math.max(layout.device.top, layout.choice.top) <= 1, `device and No project click targets never overlap: ${detail}`);
      for (const target of [layout.device, layout.choice]) {
        assert.ok(target.width > 0 && target.height > 0 && target.left >= layout.row.left - 1 && target.right <= layout.row.right + 1, `both click targets fit the standalone row: ${detail}`);
      }
      assert.ok(layout.choice.left - layout.device.right <= 12 && layout.choice.left >= layout.device.right - 1, `device and No project remain adjacent within one row: ${detail}`);
      assert.equal(layout.choiceClipped, false, `the dropdown indicator never squeezes out No project: ${detail}`);
      assert.ok(layout.choiceLabel.width > 0 && layout.indicator.width > 0 && layout.indicator.height > 0, detail);
      assert.ok(layout.indicator.left >= layout.device.left && layout.indicator.right <= layout.device.right, `the arrow slot remains inside its device button: ${detail}`);
      assert.equal(layout.deviceClipped, true, 'the long device name actually exercises ellipsis');
      assert.equal(layout.overflow, 'hidden', detail);
      assert.equal(layout.ellipsis, 'ellipsis', detail);
      await longDevice.hover();
      if (artifacts) await page.screenshot({ path: `${artifacts}/home-menu-long-device-en-${width}-24.png`, fullPage: false });
      await longDevice.focus();
      await page.keyboard.press('Enter');
      const englishDevices = page.getByRole('dialog', { name: 'Choose a device', exact: true });
      await englishDevices.waitFor({ state: 'visible' });
      await englishDevices.locator('.dw-option').filter({ has: page.getByText(localDeviceName, { exact: true }) }).click();
      await englishProjectMenu.waitFor({ state: 'hidden' });
      assert.equal((await binding()).device, 'local');
      assert.equal((await binding()).project, null);
      await englishProjectTrigger.click();
      await noProject.click();
      await englishProjectMenu.waitFor({ state: 'hidden' });
      assert.equal((await binding()).device, 'local', 'the separate No project click target retains the chosen device');
      assert.equal((await binding()).project, null);
      longDeviceLayouts.push({ width, ...layout });
    }
  } finally {
    await page.evaluate(async () => {
      document.documentElement.style.removeProperty('font-size');
      (await import('/src/composables/useLocale.ts')).setLocale('zh-CN');
    });
  }
  console.log('PASS long device name in English at 320/380px and 24px font: separate device/No project click targets, full No project label, reserved arrow slot, ellipsis and keyboard/mouse activation', JSON.stringify(longDeviceLayouts));

  // Project details expose full long paths and branch names within the viewport.
  const longDirectoryPath = '/work/long-prefix-for-project-card/多语言路径/another-parent/client-repository-tail';
  const changedWorkspace = projects[0].workspaces.find(item => item.id === 'web');
  const secondWorkspace = projects[0].workspaces.find(item => item.id === 'engine');
  const originalDirectoryPath = changedWorkspace.path, originalSecondPath = secondWorkspace.path;
  changedWorkspace.path = longDirectoryPath;
  secondWorkspace.path = '/work/notes';
  remoteOnline = false;
  longGitDetails = true;
  try {
    await page.goto(`${origin}/#/chat/${projectSession.id}`);
    const header = page.getByRole('button', { name: projects[0].title, exact: true });
    const list = page.getByRole('list', { name: '项目目录', exact: true });
    await header.waitFor();
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 850 });
      await header.hover();
      const directoryPath = list.getByTitle(longDirectoryPath, { exact: true });
      const branch = list.getByText(longGitBranch, { exact: true }).first();
      const changes = list.getByRole('img', { name: '3 处未提交改动', exact: true });
      await directoryPath.waitFor();
      await branch.waitFor();
      await changes.waitFor();
      const offlineDirectory = list.getByRole('listitem').filter({ hasText: '/work/notes' });
      await offlineDirectory.getByText('非 Git 仓库', { exact: true }).waitFor();
      await offlineDirectory.getByRole('img', { name: '离线', exact: true }).waitFor();
      const popper = page.locator('.project-directory-popper').filter({ has: list });
      await waitForMenuPaint(popper);
      const metrics = await popper.evaluate(root => {
        const box = root.getBoundingClientRect();
        return { left: box.left, right: box.right, overflow: root.scrollWidth - root.clientWidth,
          radius: getComputedStyle(root).borderTopLeftRadius };
      });
      assert.ok(metrics.left >= 0 && metrics.right <= width + 1 && metrics.overflow <= 1, JSON.stringify(metrics));
      assert.equal(metrics.radius, sidebarCardRadius, 'both project cards use the same corner radius');
      assert.equal(await directoryPath.textContent(), longDirectoryPath);
      const pathLayout = await directoryPath.evaluate(element => {
        const text = element.firstChild;
        const range = document.createRange();
        range.selectNodeContents(text);
        const pathBox = element.getBoundingClientRect(), textBox = range.getBoundingClientRect();
        return { clipStart: pathBox.left - textBox.left, clipEnd: textBox.right - pathBox.right };
      });
      assert.ok(pathLayout.clipEnd <= 1, 'the final directory name stays visible');
      if (width === 320) assert.ok(pathLayout.clipStart > 1, 'the narrow card clips the beginning of a long path');
      else assert.ok(pathLayout.clipStart <= 1, 'the desktop card expands to fit the full path');
      const branchDetails = await branch.evaluate(element => element.closest('[title]')?.getAttribute('title'));
      assert.ok(branchDetails?.includes(longGitBranch), 'truncated branch retains its full name');
      await expectAlignedRow(branch, changes, 'long branch and uncommitted count', { adjacent: true });
      await expectMatchingTextSize(branch, changes);
      if (artifacts) await page.screenshot({ path: `${artifacts}/project-header-long-directory-${width}.png`, fullPage: false });
      await page.mouse.move(0, 0);
      await list.waitFor({ state: 'hidden' });
    }
  } finally {
    changedWorkspace.path = originalDirectoryPath;
    secondWorkspace.path = originalSecondPath;
    remoteOnline = true;
    longGitDetails = false;
  }

  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  console.log(process.env.WORKSPACE_MENU_ONLY
    ? 'PASS homepage menu-only visual/interaction review, project header details; full editor flow deliberately deferred; no unexpected APIs or page errors.'
    : 'PASS project cards: hover/focus details, shared create/edit dialog, directory validation, file-picker one-click add/cancel, Finder locations, drill and column views, persisted SplitPane/sidebar/individual-column widths and view mode, context menu/favorites/copy path/favorite removal, device selection/stale-response isolation/retry/per-device browse memory after reload, save failure retry, confirmed project removal, dark/light/narrow layouts; real homepage: project path/name/alias editing, current primary binding after route re-entry; project header shows full directory/Git facts, composer controls retired, existing session sends use latest primary and refuse an unavailable primary; no unexpected APIs or page errors.');
} finally { await browser.close(); }
