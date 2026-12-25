import { exerciseAvatarIsolation } from './avatarIsolationChecks.browser.mjs';
import { exerciseDispatchStreaming } from './dispatchStreamingChecks.browser.mjs';
// Real connector -> product adapter -> existing Vue cards; all business I/O is intercepted.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const browser = await chromium.launch({ headless: true });
// Valid 1×1 RGBA PNG, including the IDAT CRC; the attachment checks exercise real browser decoding.
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const requests = [];
let releaseSlow, finishSlow;
const slowGate = new Promise(resolve => { releaseSlow = resolve; });
const slowFinished = new Promise(resolve => { finishSlow = resolve; });
try {
  const page = await browser.newPage({locale: "zh-CN"});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route(`${origin}/b8-cards`, r => r.fulfill({ contentType: "text/html", body: '<!doctype html><html><body><div id="app"></div></body></html>' }));
  await page.route("**/api/**", async route => {
    const req = route.request(), url = new URL(req.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const cookieHeader = req.headers()["cookie"] ?? "";
    const sessionCookie = cookieHeader.split(";").map(v => v.trim()).find(v => v.startsWith("Authorization="))?.slice("Authorization=".length) ?? null;
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: sessionCookie });
    if (url.pathname === "/api/files/get") {
      const path = url.searchParams.get("path");
      if (path.includes("unauthorized")) return route.fulfill({ status: 401, body: "unauthorized" });
      if (path.includes("broken")) return route.fulfill({ status: 500, body: "failed" });
      if (path.includes("slow")) {
        await slowGate;
        try { await route.fulfill({ contentType: "image/png", body: image }); }
        finally { finishSlow(); }
        return;
      }
      return route.fulfill({ contentType: "image/png", body: image });
    }
    if (url.pathname === "/api/subagents") return route.fulfill({ contentType: "application/json", body: '{"items":[]}' });
    return route.fulfill({ status: 501, body: "{}" });
  });
  await page.goto(`${origin}/b8-cards`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css'); await import('/src/styles/theme/light.css');
    const { createApp, shallowRef } = await import('/node_modules/.vite/deps/vue.js');
    const storeSource = await (await fetch('/src/stores/app.ts')).text();
    const { createPinia } = await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
    const { toItem, projectWithLive } = await import('/tests/fixtures/chatProjection.ts');
    const { setLocale } = await import('/src/composables/useLocale.ts');
    const { chatViewPolicy } = await import('/src/view/timelinePolicy.ts');
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
    const { setRenderPinia, setAppContext } = await import(rendererSource.match(/from "([^"]*vueRender.ts[^"]*)"/)[1]);
    const { vScan: scan } = await import('/src/directives/scan.ts');
    const { setUnauthorizedHandler } = await import(storeSource.match(/from "([^"]*api\/index.ts[^"]*)"/)[1]);
    // Credentials travel as the same-name session cookie since f47a0c75; the appStorage token key no longer feeds request injection.
    document.cookie = "Authorization=fixture-token; path=/";
    window.__unauthorized = 0;
    setUnauthorizedHandler(() => window.__unauthorized++);
    const app = createApp({ render: () => null }), pinia = createPinia();
    app.use(pinia); app.directive('scan', scan); app.use((await import("/src/i18n/index.ts")).i18n).mount('#app');
    setRenderPinia(pinia); setAppContext(app._context);
    window.__opened = []; window.__disposes = new Map(); window.__urls = { created: [], revoked: [] };
    window.__setLocale = setLocale;
    const recipientDirectory = shallowRef([]);
    window.__setRecipientDirectory = rows => { recipientDirectory.value = rows; };
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = create(blob); window.__urls.created.push(url); return url; };
    URL.revokeObjectURL = url => { window.__urls.revoked.push(url); revoke(url); };
    window.__renderCard = (id, payload, kind = 'tool.ended', context = {}) => {
      let host = document.getElementById(id);
      if (!host) { host = document.createElement('div'); host.id = id; host.style='padding:8px;width:650px'; document.body.append(host); }
      const node = kind === 'live'
        ? projectWithLive([], {rev:1,items:{[id]:{key:`live:tool_call:${id}`,kind:'tool_call',call_id:id,name:payload.name,title:payload.title,arguments:payload.arguments,run_id:'run',step:1}}}, chatViewPolicy)[0]
        : toItem({ entry_key: `tool:${id}`, kind, rev: 2, seq: 3, idx: 0, last_seq: 3, run_id:'run', step:1, payload }, chatViewPolicy);
      const dispose = renderContentItem(node, host, { sessionId: 'fixture-session', currentDeviceId:'parent-device', subagents: recipientDirectory, onSubagentOpen: v => window.__opened.push(v), ...context });
      if (dispose) window.__disposes.set(id, dispose);
      return node;
    };
    window.__unmountCard = id => { window.__disposes.get(id)?.(); window.__disposes.delete(id); };
  });
  const render = (id, payload, kind, context) => page.evaluate(
    ({id,payload,kind,context}) => window.__renderCard(id,payload,kind,context),
    {id,payload,kind,context},
  );
  await page.evaluate(() => window.__setLocale('zh-CN'));
  await render('mcp-source-warning', {
    failed_sources: [
      { name: 'docs', reason: 'mcp_timeout' },
      { name: 'search', reason: 'mcp_not_authorized' },
    ],
  }, 'tools.resolved');
  {
    const warning = page.locator('#mcp-source-warning');
    const summary = warning.getByText('部分 MCP 工具源不可用', { exact: true });
    const docs = warning.getByText('docs', { exact: true });
    const search = warning.getByText('search', { exact: true });
    await summary.waitFor();
    await docs.waitFor({ state: 'hidden' });
    await search.waitFor({ state: 'hidden' });
    await summary.click();
    await docs.waitFor();
    await search.waitFor();
    await warning.getByText('准备超时', { exact: true }).waitFor();
    await warning.getByText('服务拒绝授权', { exact: true }).waitFor();
    await summary.click();
    await docs.waitFor({ state: 'hidden' });
  }
  for (const language of ['zh-CN', 'en', 'zh-CN']) {
    await page.evaluate(language => window.__setLocale(language), language);
    for (const [name, title, english, chinese] of [
      ['Read', 'Read File', 'Read file', '读取文件'],
      ['Write', 'Write File', 'Write file', '写入文件'],
      ['Bash', 'Run Command', 'Run command', '执行命令'],
    ]) {
      for (const kind of ['live', 'model.call.tool_call', 'tool.dispatched', 'tool.ended']) {
        const id = `locale-${name}-${kind.replaceAll('.', '-')}`;
        const args = { path: '/tmp/locale.txt', content: 'updated', command: 'pwd', intent: '在当前工作区执行 pwd' };
        await render(id, { name, title, call_id: id, arguments: kind === 'live' ? JSON.stringify(args) : args,
          ...(kind === 'tool.ended' ? { outcome: 'completed', message: { content: 'result' },
            ...(name === 'Write' ? { file_change: { path: args.path, change: 'modified' } } : {}) } : {}) }, kind);
        const card = page.locator(`#${id}`);
        await card.getByText(language === 'zh-CN' ? chinese : english, {exact:true}).waitFor();
        if (name === 'Bash') await card.getByText(args.intent, {exact:true}).waitFor();
      }
    }
  }
  console.log('PASS declared tool titles across live and persisted stages in Chinese and English');
  for (const kind of ['live', 'model.call.tool_call', 'tool.ended']) {
    const id = `mcp-call-title-${kind.replaceAll('.', '-')}`;
    const title = 'Query @catalog {filter}';
    const name = 'fixture.search';
    const args = { query: 'fixture' };
    await render(id, { name, title, call_id: id, arguments: kind === 'live' ? JSON.stringify(args) : args,
      ...(kind === 'tool.ended' ? { outcome: 'completed' } : {}) }, kind);
    await page.locator(`#${id}`).getByText(title, { exact: true }).waitFor();
  }
  console.log('PASS MCP tool title: server-declared text remains visible during preparation, proposal and settlement');
  await page.evaluate(() => import('/src/styles/theme/dark.css'));
  await render('approval-colour-reference', { name: 'WaitMailbox', call_id: 'approval-colour-reference', arguments: {} }, 'tool.dispatched');
  const referenceHourglass = page.locator('#approval-colour-reference .wait-hourglass');
  const hourglassPalette = icon => icon.evaluate(element => ({
    outline: getComputedStyle(element.querySelector('path[stroke]')).stroke,
    sand: getComputedStyle(element.querySelector('.hourglass-sand')).fill,
  }));
  for (const name of ['Write', 'Edit', 'Bash', 'fixture.search', 'ChangeDirectory', 'SwitchWorkspace']) {
    const id = `human-approval-${name.replace('.', '-')}`;
    const payload = { name, call_id: id, arguments: { path: '/tmp/approval.txt', command: 'pwd', content: 'fixture' } };
    const card = page.locator(`#${id}`);
    const hourglass = card.locator('.wait-hourglass');
    await render(id, { ...payload, approval_request: { block_id: id, reviewer: 'human' } }, 'approval.started');
    await hourglass.scrollIntoViewIfNeeded();
    await page.waitForFunction(id => document.getElementById(id)?.querySelector('.hourglass-turn')
      ?.getAnimations().some(animation => animation.playState === 'running'), id);
    assert.equal(await card.getByRole('button', { name: /^(拒绝|允许)$/ }).count(), 0);
    assert.equal(await card.locator('.chat-icon-warning').count(), 0);
    for (const dark of [false, true]) {
      await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark);
      assert.deepEqual(await hourglassPalette(hourglass), await hourglassPalette(referenceHourglass), `${name}: original hourglass palette in ${dark ? 'dark' : 'light'} mode`);
    }
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
    const { width, height } = await hourglass.boundingBox();
    assert.deepEqual([width, height], [16, 16], `${name}: approval indicator has a 16px square viewport`);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await hourglass.evaluate(element => element.getAnimations({ subtree: true }).length), 0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await render(id, { ...payload, outcome: 'completed' }, 'tool.ended');
    assert.equal(await hourglass.count(), 0);
  }
  await page.evaluate(() => window.__unmountCard('approval-colour-reference'));
  console.log('PASS human approval tool cards: original palette, 16px animated hourglass, reduced motion and settlement');
  const longCommand = `printf '%s\\n' '${'fixture '.repeat(24).trim()}'\npwd`;
  for (const [kind, description] of [['tool.dispatched', '检查工作目录'], ['tool.ended', '']]) {
    const id = `shell-preview-${kind.split('.').at(-1)}`;
    await render(id, {
      name: 'Bash', call_id: id, arguments: { command: longCommand, description },
      ...(kind === 'tool.ended' ? { outcome: 'completed', message: { content: 'fixture output' } } : {}),
    }, kind);
    const card = page.locator(`#${id}`);
    const preview = card.getByText(description || longCommand, { exact: true });
    const copy = card.getByRole('button', { name: '复制命令', exact: true });
    await preview.hover();
    assert.equal(await preview.evaluate(element => element.closest('[title]')?.getAttribute('title') ?? null), null,
      `${kind}: hovering the preview does not show a native tooltip`);
    assert.equal(await copy.count(), 0, `${kind}: the card stays collapsed on hover`);
    await preview.click();
    await copy.waitFor();
    assert.equal(await card.locator('.shell-command-text').textContent(), longCommand);
  }
  console.log('PASS shell preview: no native tooltip on hover; expanding shows the verbatim command and its copy action');
  // The Bash card's declared cwd (the tool's own `cwd` argument) is shown as a device tag plus the
  // path, in the same adaptive label|value grid as the process detail: the label column never wraps
  // and every wrapped line of a value shares one left edge, at any card width in both themes.
  const longCwd = '/tmp/anywhere-code-dev/devices/local/workspaces/ws-UYSKKG-rZzGUC-with-a-much-longer-segment';
  const shellFactsId = 'shell-facts-cwd';
  await render(shellFactsId, { name: 'Bash', call_id: shellFactsId, outcome: 'completed',
    arguments: { command: 'npm run test:env && npm run check', cwd: longCwd }, message: { content: 'fixture output' } });
  const shellFacts = page.locator(`#${shellFactsId}`);
  await shellFacts.locator('.shell-header').click();
  await shellFacts.locator('.shell-facts').waitFor();
  {
    const card = page.locator(`#${shellFactsId}`);
    await page.evaluate(async () => import('/src/styles/theme/dark.css'));
    // The tag resolves its device through the product's device catalog (`DeviceDirTag` receives it as a
    // prop). This fixture has no engine-bound catalog, which covers the fallback branch: a device that
    // is not in the catalog shows its raw id and no invented name. The named branch is asserted in
    // backgroundProcesses.browser.mjs, where the catalog is handed to the process detail directly.
    assert.equal(await card.locator('.device-dir-tag-name').innerText(), 'parent-device', 'a device outside the catalog falls back to its raw id');
    assert.equal(await card.locator('.device-dir-tag').getAttribute('title'), 'parent-device', 'no invented name appears in the tooltip for an unknown device');
    for (const dark of [false, true]) {
      await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
      for (const width of [620, 360]) {
        await card.evaluate((host, width) => { host.style.width = `${width}px`; }, width);
        const label = `Bash cwd ${dark ? 'dark' : 'light'} ${width}px`;
        // The facts use the whole row width. The directory has no label (its device tag says what it
        // is): the path starts right after the tag while it fits, and every wrapped line starts from
        // the beginning of the row. The command keeps its label so it can be told from the output.
        const geometry = await card.locator('.shell-facts').evaluate(node => {
          const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, right: r.right, width: r.width, height: r.height, y: r.y }; };
          const linesOf = el => {
            const range = document.createRange(); range.selectNodeContents(el);
            const rows = new Map();
            for (const line of range.getClientRects()) {
              if (line.width <= 1) continue;
              const key = Math.round(line.top / 4);
              const row = rows.get(key) ?? { x: line.left, right: line.right };
              row.x = Math.min(row.x, line.left); row.right = Math.max(row.right, line.right);
              rows.set(key, row);
            }
            return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row);
          };
          const block = rect(node), contentLeft = block.x + parseFloat(getComputedStyle(node).paddingLeft);
          const cwd = node.querySelector('.device-dir')?.closest('.shell-fact') ?? null;
          const command = node.querySelector('.shell-command-text');
          return { block, contentLeft, overflow: node.scrollWidth > node.clientWidth + 1,
            labels: [...node.querySelectorAll('.shell-detail-label')].map(el => el.textContent),
            cwd: cwd ? { box: rect(cwd), tagRight: cwd.querySelector('.device-dir-tag').getBoundingClientRect().right, pathLines: linesOf(cwd.querySelector('.device-dir-path')) } : null,
            command: command ? { labelRight: node.querySelector('.shell-detail-label').getBoundingClientRect().right, lines: linesOf(command), box: rect(command.closest('.shell-fact')) } : null };
        });
        const near = (a, b) => Math.abs(a - b) <= 1;
        assert.equal(geometry.labels.join('|'), '命令', `${label}: only the command carries a label`);
        assert.equal(geometry.overflow, false, `${label}: facts do not overflow the card`);
        assert.equal((await card.locator('.device-dir-path').innerText()).trim(), longCwd, `${label}: the path is shown whole`);
        assert.equal(await card.locator('.device-dir-tag svg').count(), 1, `${label}: the device tag carries its type icon`);
        const what = `${label} · directory`;
        assert(near(geometry.cwd.box.x, geometry.contentLeft) && near(geometry.cwd.box.right, geometry.block.right - parseFloat(await card.locator('.shell-facts').evaluate(node => getComputedStyle(node).paddingRight))), `${what}: the row spans the whole content width`);
        assert(near(geometry.cwd.pathLines[0].x, geometry.cwd.tagRight + 6), `${what}: the path starts right after the device tag`);
        for (const line of geometry.cwd.pathLines.slice(1)) assert(near(line.x, geometry.contentLeft), `${what}: a wrapped path line starts from the beginning of the row`);
        assert(geometry.command.box.y >= geometry.cwd.box.y + geometry.cwd.box.height - 1, `${label}: the command starts on its own row below the directory`);
        assert(near(geometry.command.lines[0].x, geometry.command.labelRight + 8), `${label} · command: the first line follows the label`);
        for (const line of geometry.command.lines.slice(1)) assert(near(line.x, geometry.contentLeft), `${label} · command: a wrapped line starts from the beginning of the row`);
        // The copy action floats over the block's top-right corner and must never cover a glyph of
        // the path or the command, whatever the card width: compare its box against every text line.
        await card.locator('.shell-facts').hover();
        const overlap = await card.locator('.shell-facts').evaluate(node => {
          const button = node.querySelector('.command-copy-btn').getBoundingClientRect();
          const lines = [];
          for (const selector of ['.device-dir-path', '.shell-command-text', '.device-dir-tag-name', '.shell-detail-label']) {
            for (const el of node.querySelectorAll(selector)) {
              const range = document.createRange(); range.selectNodeContents(el);
              for (const rect of range.getClientRects()) if (rect.width > 1 && rect.height > 1) lines.push({ selector, rect });
            }
          }
          return lines.filter(({ rect }) => rect.left < button.right && rect.right > button.left && rect.top < button.bottom && rect.bottom > button.top)
            .map(({ selector }) => selector);
        });
        assert.deepEqual(overlap, [], `${label}: the copy action covers no text`);
        await card.screenshot({ path: `/tmp/shell-card-facts-${dark ? 'dark' : 'light'}-${width}.png`, animations: 'disabled' });
      }
    }
    await page.locator(`#${shellFactsId}`).evaluate(host => { host.style.width = ''; });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
  }
  // A command without a declared cwd shows the command row alone, with no empty directory row.
  {
    const id = 'shell-facts-no-cwd';
    await render(id, { name: 'Bash', call_id: id, outcome: 'completed', arguments: { command: 'pwd' }, message: { content: '' } });
    const card = page.locator(`#${id}`);
    await card.locator('.shell-header').click();
    assert.equal(await card.locator('.shell-detail-label').allTextContents().then(texts => texts.join('|')), '命令', 'no cwd argument: only the command row is rendered');
    assert.equal(await card.locator('.device-dir-tag').count(), 0, 'no cwd argument: no device tag is invented');
  }
  console.log('PASS Bash card cwd: device tag + whole path as running text at 620/360px in light and dark; no directory row without a declared cwd');
  for (const name of ["Write", "Bash", "CustomTool"]) {
    for (const outcome of ["completed", "denied", "interrupted"]) {
      const id = `${name}-${outcome}`;
      await render(id, { name, call_id:id, outcome, arguments:{path:'/tmp/a.txt',content:'planned',command:'pwd'}, message:{content:`${id} actual result`,outcome,is_error:outcome!=='completed'} });
      const card = page.locator(`#${id}`);
      if (outcome !== 'completed') {
        const status = outcome === 'interrupted' ? (name === 'Write' ? '已打断' : '已中断') : (name === 'Write' ? '已拒绝' : '失败');
        await card.getByTitle(status, {exact:true}).waitFor();
        assert.equal(await card.locator('.is-scan').count(), 0);
        await (name === 'Write' ? card.locator('header') : name === 'Bash' ? card.locator('.shell-header') : card.getByRole('button', { expanded: false })).click();
        await card.getByText(`${id} actual result`, {exact:true}).waitFor();
        assert.doesNotMatch(await card.innerText(), /命令执行成功|已应用/);
      }
    }
  }
  for (const [language, labels] of [
    ['zh-CN', { completed: '命令执行成功（无输出）', failed: '命令执行失败（无输出）', interrupted: '已中断' }],
    ['en', { completed: 'Command succeeded (no output)', failed: 'Command failed (no output)', interrupted: 'Interrupted' }],
  ]) {
    await page.evaluate(language => window.__setLocale(language), language);
    for (const outcome of ['completed', 'failed', 'interrupted']) {
      const id = `empty-shell-${language}-${outcome}`;
      await render(id, { name: 'Bash', call_id: id, outcome, arguments: { command: 'pwd' },
        message: { content: '', outcome, is_error: outcome !== 'completed' } });
      const card = page.locator(`#${id}`);
      await card.locator('.shell-header').click();
      const empty = card.locator('.shell-empty');
      await empty.getByText(labels[outcome], { exact: true }).waitFor();
      assert.equal((await empty.innerText()).trim(), labels[outcome]);
      assert.equal(await empty.locator('svg').count(), 1);
      if (outcome === 'interrupted') {
        assert.equal(await empty.locator('svg').getAttribute('viewBox'), '0 0 1024 1024', 'interrupted empty output uses the supplied broken-link glyph');
      }
    }
  }
  await page.evaluate(() => window.__setLocale('zh-CN'));
  console.log('PASS empty shell outcomes: success, failure and interruption retain distinct Chinese/English copy; interruption uses the broken-link glyph');
  for (const name of ["Write", "Bash", "CustomTool"]) {
    const id = `notice-${name}`;
    const notes = [{role:"system-reminder",kind:"tool_interrupted",title:"",content:`${name} 被用户停止：调用结果未知`,by:"user"}];
    const node = await render(id, {name,call_id:id,outcome:"interrupted",arguments:{path:"/tmp/a.txt",command:"pwd"},message:{role:"tool",content:"",system_reminders:notes,outcome:"interrupted",is_error:true}});
    assert.deepEqual(node.systemReminders, notes, 'connector must preserve typed reminders separately');
    const card = page.locator(`#${id}`);
    await (name === "Write" ? card.locator("header") : name === "Bash" ? card.locator(".shell-header") : card.getByRole("button", {expanded:false})).click();
    await card.getByText(notes[0].content, {exact:true}).waitFor();
    assert.doesNotMatch(await card.innerText(), /结果为空|命令执行失败（无输出）/);
  }
  // Current engine receipts only carry status. Recipient identity comes from args and the complete session snapshot.
  await render('send-recipient', { name: 'SendSubagentMessage', call_id: 'send-recipient', outcome: 'completed',
    arguments: { agent_id: 'finished-child-id', task_title: '补充结论', task: '请补充第二部分结论' },
    message: { content: JSON.stringify({ status: 'sent' }) } });
  const sentCard = page.locator('#send-recipient');
  await sentCard.getByText('finished-child-id', { exact: true }).waitFor();
  const sendButton = sentCard.getByRole('button');
  assert.equal(await sendButton.getAttribute('aria-description'), '打开子智能体详情');
  for (const status of ['idle', 'running']) {
    await page.evaluate(status => window.__setRecipientDirectory([
      { agentId: 'another-id', label: 'finished-child-id', name: 'wrong-name', lastTitle: 'wrong-task' },
      { agentId: 'finished-child-id', label: '实际收件代理', name: 'researcher', status, lastOutcome: 'completed', lastTitle: '不要拿任务名作代理名' },
    ]), status);
    await sentCard.getByText('实际收件代理', { exact: true }).waitFor();
    assert.equal(await sentCard.getByText('不要拿任务名作代理名', { exact: true }).count(), 0);
    assert.equal(await sendButton.getAttribute('aria-expanded'), null);
    assert.equal(await sentCard.locator('.is-scan').count(), 0, 'recipient lifecycle does not change the settled send state');
  }
  const openedBefore = await page.evaluate(() => window.__opened.length);
  await sendButton.click();
  const recipientOpen = await page.evaluate(() => window.__opened.at(-1));
  assert.equal(await page.evaluate(() => window.__opened.length), openedBefore + 1);
  assert.equal(await sentCard.getByText('请补充第二部分结论', { exact: true }).count(), 0);
  assert.equal(recipientOpen.childAgentId, 'finished-child-id');
  assert.equal(recipientOpen.agentLabel, '实际收件代理');
  assert.equal(recipientOpen.task, '补充结论');
  assert.equal(recipientOpen.sendOrigin, true);
  await page.evaluate(() => window.__setRecipientDirectory([]));
  await sentCard.getByText('finished-child-id', { exact: true }).waitFor();
  await page.evaluate(async () => {
    // Seed the exact cache instance imported by the real component, including Vite's HMR query.
    const inlineSource = await (await fetch('/src/components/chat/InlineSubagentAvatar.vue')).text();
    const cacheUrl = inlineSource.match(/from "([^"]*\/caches\/resources\.ts[^"]*)"/)[1];
    const { subagentsCache } = await import(cacheUrl);
    window.__avatarCatalogCache = subagentsCache;
    window.__savedAvatarCatalog = subagentsCache.items.value;
    subagentsCache.set([
      { state_key: 'definition:a', name: 'researcher', label: '同名代理', avatar: { shape: 'star', color: 'blue' } },
      { state_key: 'definition:b', name: 'reviewer', label: '同名代理', avatar: { shape: 'flower', color: 'pink' } },
    ]);
    window.__setRecipientDirectory([
      { agentId: 'another-child', name: 'researcher', label: '同名代理' },
      { agentId: 'finished-child-id', name: 'reviewer', label: '同名代理' },
    ]);
  });
  const avatarRequestsBefore = requests.filter(request => request.path === '/api/subagents').length;
  // Avatars are name hashes; the stale `avatar` on the seeded catalogue entries is ignored. The recipient
  // `finished-child-id` is `reviewer`, so it must show reviewer's hash, never researcher's, although the two
  // definitions share one display label.
  // Computed in the browser from the real module, so the expectation follows the hash rather than a copied shape.
  const { reviewer: reviewerShape, researcher: researcherShape } = await page.evaluate(async () => {
    const { defaultAgentAvatar } = await import('/src/utils/agentAvatar.ts');
    return { reviewer: defaultAgentAvatar('reviewer').shape, researcher: defaultAgentAvatar('researcher').shape };
  });
  assert.notEqual(reviewerShape, researcherShape, 'fixture precondition: same-label definitions hash differently');
  for (const kind of ['subagent_message', 'subagent_result', 'background_process']) {
    await render(`avatar-inbox-${kind}`, { kind, source: 'inbox', title: '同一代理的汇报', content: '完整消息正文', origin: { agent_id: 'finished-child-id' } }, 'inbox.message');
  }
  for (const card of [sentCard, page.locator('#avatar-inbox-subagent_message'), page.locator('#avatar-inbox-subagent_result')]) {
    await card.getByText('同名代理', { exact: true }).waitFor();
    const avatar = card.locator('.inline-subagent-avatar');
    await avatar.waitFor();
    const appearance = await avatar.evaluate(element => {
      const box = element.getBoundingClientRect();
      const label = element.nextElementSibling.getBoundingClientRect();
      return {
        width: box.width, height: box.height, shape: element.dataset.shape, state: element.dataset.state, svg: element.innerHTML,
        centerOffset: (box.top + box.height / 2) - (label.top + label.height / 2),
      };
    });
    assert.ok(Math.abs(appearance.centerOffset + 1) <= 0.5, `avatar sits slightly above the label center (${await card.getAttribute('id')}): ${appearance.centerOffset}px`);
    const size = card === sentCard ? 18 : 16;
    assert.equal(appearance.width, size);
    assert.equal(appearance.height, size);
    assert.equal(appearance.shape, reviewerShape, `same display labels cannot select another definition avatar (${await card.getAttribute('id')})`);
    assert.equal(appearance.state, 'idle');
    await page.waitForTimeout(120);
    assert.equal(await avatar.innerHTML(), appearance.svg, 'historical message avatars stay still');
  }
  assert.equal(await sentCard.locator('.chat-icon-send-message').count(), 1, 'sending keeps the original message bubble icon');
  assert.equal(await page.locator('#avatar-inbox-subagent_result .chat-icon-agent-inbox').count(), 1, 'receiving keeps the original inbox identity icon');
  assert.equal(await page.locator('#avatar-inbox-background_process .inline-subagent-avatar').count(), 0, 'background messages have no subagent avatar');
  assert.equal(requests.filter(request => request.path === '/api/subagents').length, avatarRequestsBefore, 'inline message avatars do not add catalogue requests');
  await page.evaluate(() => {
    window.__avatarCatalogCache.set(window.__savedAvatarCatalog);
    window.__setRecipientDirectory([]);
  });
  console.log('PASS send recipient and message avatars: full directory identity, same-label isolation, static 18px send and 16px receive avatars without extra requests, original message icons and detail target');
  for (const name of ["DispatchSubagent", "SendSubagentMessage", "SendParentMessage"]) {
    const id = `notice-${name}`;
    const notes = [{role:"system-reminder",kind:"tool_interrupted",title:"",content:`${name} 被用户停止：消息未发出`,by:"user"}];
    await render(id, {name,call_id:id,outcome:"interrupted",arguments:{agent_id:"child",title:"任务",message:"指令正文",task:"任务"},message:{role:"tool",content:"",system_reminders:notes,outcome:"interrupted",is_error:true}});
    const card = page.locator(`#${id}`);
    if (name === "SendParentMessage") await card.getByRole("button", {expanded:false}).click();
    await card.getByText(notes[0].content, {exact:true}).waitFor();
  }
  console.log('PASS current tool outcomes: all three real cards preserve success, denied and interrupted; actual reason remains readable and terminal cards stop scanning');
  for (const [name, declaredTitle, title] of [['Write', 'Write File', '写入文件'], ['Bash', 'Run Command', '执行命令'], ['CustomTool', undefined, 'CustomTool'], ['List', 'List Files', '列出目录']]) {
    const id = `empty-preparing-${name}`;
    await render(id, { name, title: declaredTitle, arguments: '{}' }, 'live');
    const card = page.locator(`#${id}`);
    await card.getByText(title, { exact: true }).waitFor();
    assert.equal((await card.innerText()).trim(), title, `${name}: missing data contributes no text or separator`);
  }
  for (const [name, title] of [['Write', 'Write File'], ['Bash', 'Run Command'], ['CustomTool']]) {
    const id=`stream-${name}`;
    await render(id,{name,title,arguments:name==='Write'?'{"path":"/tmp/stream.txt","content":"live':name==='Bash'?'{"description":"live command","command":"pw':'{"query":"part'},'live');
    await page.locator(`#${id} .is-scan`).first().waitFor();
    if (name === 'Write') await page.locator(`#${id}`).getByText('stream.txt',{exact:true}).waitFor();
    const card = page.locator(`#${id}`);
    assert.equal(await card.getByText('准备中', { exact: true }).count(), 0);
    if (name === 'Bash') {
      await card.getByText('live command', { exact: true }).waitFor();
      await card.getByText('执行命令', { exact: true }).click();
      await card.getByText('pw', { exact: true }).waitFor();
      assert.equal(await card.getByRole('button', { name: '复制命令', exact: true }).count(), 0);
    }
    await render(id,{name,title,call_id:id,arguments:{path:'/tmp/stream.txt',content:'live',command:'pwd'}},'tool.dispatched');
    await page.locator(`#${id} .is-scan`).first().waitFor();
    if (name === 'Bash') {
      // The same mounted row stays expanded across live → dispatched. Only complete arguments can be copied.
      await card.getByText('pwd', { exact: true }).waitFor();
      await card.getByRole('button', { name: '复制命令', exact: true }).waitFor();
    }
    await render(id,{name,title,call_id:id,outcome:'completed',arguments:{path:'/tmp/stream.txt',content:'live',command:'pwd'},message:{content:'ended',execution_time_ms:240001}});
    assert.equal(await page.locator(`#${id} .is-scan`).count(),0);
    if(name!=='Write') await page.locator(`#${id}`).getByText('4分钟',{exact:true}).waitFor();
  }
  await render('background',{name:'Bash',outcome:'completed',arguments:{command:'long task'},message:{content:'current result'},background_process:{process_id:'p',device_id:'child-device',reason:'budget'}});
  await page.locator('#background').getByText('· 后台运行',{exact:true}).waitFor();
  console.log('PASS current live-to-ended cards: active scan clears, real execution duration and declared background process render');
  for (const [id,device,path] of [['parent-image','parent-device','/data/media/a #图.png'],['child-image','child-device','/data/media/child.png'],['broken-image','child-device','/data/media/broken.png'],['unauthorized-image','child-device','/data/media/unauthorized.png']]) {
    await render(id,{name:'Read',outcome:'completed',arguments:{path:'/original.png'},message:{content:'image text remains readable',attachments:[{device_id:device,path,mime_type:'image/png',filename:'actual.png'}]}},undefined,{currentDeviceId:'wrong-device'});
    assert.equal(requests.some(r=>r.query?.path===path),false,'collapsed images must not fetch');
    await page.locator(`#${id}`).getByRole("button", { expanded: false }).click();
    if(id.includes('broken')||id.includes('unauthorized')) await page.locator(`#${id}`).getByText('图片加载失败',{exact:true}).waitFor();
    else {
      const attachment = page.locator(`#${id} .tc-image img`);
      // Native lazy images need to enter the viewport before their source is loaded.
      await attachment.scrollIntoViewIfNeeded();
      await attachment.evaluate(img => img.decode());
      assert.equal(await attachment.evaluate(img => img.complete && img.naturalWidth === 1 && img.naturalHeight === 1), true, `${id}: the authenticated PNG is decoded into real pixels`);
    }
    const req=requests.find(r=>r.query?.path===path); assert.equal(req.query.deviceId,device);assert.equal(req.authorization,'fixture-token');
  }
  assert.equal(await page.evaluate(()=>window.__unauthorized),1);
  await render('non-image',{name:'Read',outcome:'completed',arguments:{path:'/text.txt'},message:{content:'plain file result',attachments:[{device_id:'child-device',path:'/text.txt',mime_type:'text/plain',filename:'text.txt'}]}});
  await page.locator('#non-image').getByRole('button', { expanded: false }).click(); await page.locator('#non-image').getByText('plain file result',{exact:true}).waitFor();
  assert.equal(await page.locator('#non-image .tc-image img').count(),0);assert.equal(requests.some(r=>r.query?.path==='/text.txt'),false);
  await page.locator('#parent-image').getByRole('button', { expanded: true }).click();
  await page.evaluate(()=>window.__unmountCard('child-image'));
  const urls=await page.evaluate(()=>window.__urls);assert.deepEqual(new Set(urls.created),new Set(urls.revoked));
  await render('slow-image',{name:'Read',outcome:'completed',message:{attachments:[{device_id:'child-device',path:'/data/slow.png',mime_type:'image/png'}]}});
  await Promise.all([page.waitForRequest(r=>r.url().includes('/api/files/get')&&r.url().includes('slow')),page.locator('#slow-image').getByRole('button', { expanded: false }).click()]);
  await page.evaluate(()=>window.__unmountCard('slow-image'));
  releaseSlow();await slowFinished;
  assert.deepEqual(await page.evaluate(()=>window.__urls),urls,'late image response cannot allocate a blob after unmount');
  console.log('PASS current Read image attachments: explicit parent/child device paths, encoded filenames, authenticated fetch, 401 callback, image failure, text-only result, collapsed laziness and object URL cleanup');
  await render('dispatch',{name:'DispatchSubagent',call_id:'dispatch',outcome:'interrupted',child_agent_id:'child-authority',arguments:{task_title:'当前派遣',task:'真实指令'},message:{content:'interrupted actual result'}});
  await page.locator('#dispatch').getByRole('button').first().click();assert.equal(await page.evaluate(()=>window.__opened.at(-1).childAgentId),'child-authority');
  await page.evaluate(async () => {
    const { createApp, h, ref, provide } = await import('/node_modules/.vite/deps/vue.js');
    const { default: DispatchCard } = await import('/src/components/chat/toolcards/cards/DispatchSubagentCard.vue');
    const dispatchSource = await (await fetch('/src/components/chat/toolcards/cards/DispatchSubagentCard.vue')).text();
    const { SUBAGENT_FACTS_KEY, indexDispatchFacts } = await import(dispatchSource.match(/from "([^"]*\/dispatchCardView\.ts[^"]*)"/)[1]);
    const { projectSubagentRows } = await import('/src/services/timeline/projection.ts');
    const { projectActiveSubagents, projectFinishedFromSnapshot } = await import('/src/components/chat/activeSubagentProjection.ts');
    const { vScan } = await import('/src/directives/scan.ts');
    const facts = ref(new Map());
    const apps = [];
    window.__terminalDispatch = { facts, apps };
    const dispatchStartedAt = Date.now() / 1000 - 12;
    for (const [id, firstRoundState, state] of [['done', 'completed', 'idle'], ['failed', 'failed', 'idle'], ['stopped', 'cancelled', 'idle'], ['reused', 'completed', 'running'], ['live', null, 'running']]) {
      const callId = `call_terminal_${id}`;
      const outcome = firstRoundState === 'cancelled' ? 'interrupted' : firstRoundState;
      const rows = projectSubagentRows([{ agent_id: `child-${id}`, parent_call_id: callId, name: 'reviewer', label: '审查员', status: state, run_id: id === 'reused' ? 'run-followup' : `run-${id}`, last_outcome: id === 'reused' ? null : outcome, suspended: false,
        dispatch_run: { parent_call_id: callId, trigger_request_id: `delivery-${id}`, run_id: `run-${id}`, outcome, started_at: dispatchStartedAt, finished_at: outcome ? dispatchStartedAt + 12 : null },
        todos: [{ id: 'todo', content: '继续运行中的任务', status: 'in_progress' }] }]);
      for (const [key, fact] of indexDispatchFacts(projectActiveSubagents(rows), projectFinishedFromSnapshot(rows))) facts.value.set(key, fact);
      const host = document.createElement('section'); host.id = `terminal-${id}`; host.style.cssText = 'width:360px;padding:8px'; document.body.append(host);
      const toolCall = { id: callId, name: 'DispatchSubagent', source: 'builtin', serverName: '', title: '派遣', status: 'done', args: JSON.stringify({ name: 'reviewer', task_title: '检查全部修改并报告结果'.repeat(20), task: '完整任务指令' }), result: JSON.stringify({ agent_id: `child-${id}`, output: { text: `${id}完整结果或错误原因` } }) };
      const app = createApp({ setup() { provide(SUBAGENT_FACTS_KEY, facts); return () => h(DispatchCard, { toolCall, onOpenSubagent: view => window.__opened.push(view) }); } });
      app.directive('scan', vScan); app.use((await import('/src/i18n/index.ts')).i18n); app.mount(host); apps.push(app);
    }
  });
  // The dispatch row stays single-line, with a static 16px avatar and a details arrow.
  for (const [id, agentName] of [['done', '审查员'], ['failed', '审查员'], ['stopped', '审查员'], ['reused', '审查员']]) {
    const card = page.locator(`#terminal-${id}`);
    await card.getByText(agentName, { exact: true }).waitFor();
    const geometry = await card.evaluate(root => {
      const button = root.querySelector('button'), task = root.querySelector('.dispatch-row-task'), agent = root.querySelector('.dispatch-row-agent');
      const avatar = agent.querySelector('.idle-character');
      const action = root.querySelector('.dispatch-row-action'), name = root.querySelector('.dispatch-row-agent-name');
      const wand = action.querySelector('.chat-icon-dispatch-subagent'), label = action.querySelector('span');
      const centre = element => { const box = element.getBoundingClientRect(); return box.top + box.height / 2; };
      const centres = [wand, label, avatar, name, task].map(centre);
      return { height: button.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(button).lineHeight),
        avatarWidth: avatar.getBoundingClientRect().width, avatarHeight: avatar.getBoundingClientRect().height,
        bubbleLeads: wand.getBoundingClientRect().right < label.getBoundingClientRect().left,
        overflow: button.scrollWidth > button.clientWidth + 1, ellipsis: getComputedStyle(task).textOverflow, taskClipped: task.scrollWidth > task.clientWidth,
        agentClipped: name.scrollWidth > name.clientWidth + 1, baselineSpread: Math.max(...centres) - Math.min(...centres),
        trailing: root.querySelectorAll('.sa-state, .sa-run-elapsed, .sa-run-todo').length,
        arrowLeadsToDetails: button.querySelector('.chat-icon-arrow-right').getBoundingClientRect().left >= task.getBoundingClientRect().right,
        copy: root.innerText.replace(/\s+/g, '') };
    });
    assert.ok(geometry.height >= geometry.lineHeight && geometry.height <= geometry.lineHeight + 8, `${id}: terminal dispatch is a single line (height=${geometry.height}, line-height=${geometry.lineHeight})`);
    assert.equal(geometry.avatarWidth, 16, `${id}: the subagent avatar is a 16px icon`);
    assert.equal(geometry.avatarHeight, 16);
    assert.equal(geometry.overflow, false);
    assert.equal(geometry.ellipsis, 'ellipsis');
    assert.equal(geometry.taskClipped, true);
    assert.equal(geometry.agentClipped, false, 'a long task cannot squeeze a short agent name into an unreadable fragment');
    assert.equal(geometry.bubbleLeads, true, `${id}: the magic wand precedes the dispatch label`);
    assert.ok(geometry.baselineSpread <= 1, `${id}: bubble, action word, avatar, agent name and task share one line (spread=${geometry.baselineSpread})`);
    assert.equal(geometry.trailing, 0, `${id}: no status, duration or activity line trails the row`);
    assert.equal(geometry.arrowLeadsToDetails, true, `${id}: the details arrow follows the task`);
    assert.equal(geometry.copy, `创建代理·${agentName}·${'检查全部修改并报告结果'.repeat(20)}`, `${id}: the row reads action · agent · task only`);
    assert.equal(await card.locator('.dispatch-row-task').getAttribute('title'), '完整任务指令', `${id}: hovering the task keeps the complete instruction`);
    const avatar = card.locator('.idle-character'), frame = await avatar.innerHTML();
    await page.waitForTimeout(180);
    assert.equal(await avatar.innerHTML(), frame, `${id}: the small avatar stays still in every terminal state`);
    assert.equal(await avatar.getAttribute('data-state'), 'idle', `${id}: the summary avatar carries no state animation`);
    await card.getByRole('button').click();
    const opened = await page.evaluate(() => window.__opened.at(-1));
    assert.equal(opened.childAgentId, `child-${id}`);
    assert.equal(opened.output, `${id}完整结果或错误原因`, 'compact card keeps full result/error in the details payload');
  }
  // A running child is the same one-line summary: no badge, no activity line, no todo copy, and the row height does not
  // change between settled and running (so a re-dispatch never shifts the timeline).
  const settledHeight = await page.locator('#terminal-done button').evaluate(button => button.getBoundingClientRect().height);
  for (const id of ['reused', 'live']) {
    const running = await page.locator(`#terminal-${id}`).evaluate(root => {
      const button = root.querySelector('button'), avatar = root.querySelector('.idle-character');
      return { height: button.getBoundingClientRect().height, avatar: avatar.getBoundingClientRect().height,
        quiet: root.querySelectorAll('.sa-state, .sa-run-elapsed, .sa-run-todo, .is-scan').length,
        copy: root.innerText.replace(/\s+/g, ''), overflow: button.scrollWidth > button.clientWidth + 1 };
    });
    assert.equal(running.height, settledHeight, `${id}: a running child keeps the settled one-row height`);
    assert.equal(running.avatar, 16);
    assert.equal(running.quiet, 0, `${id}: a running card shows no status, duration or activity line`);
    assert.doesNotMatch(running.copy, /运行中|继续运行中的任务/, `${id}: the retired badge and todo copy are not rendered`);
    assert.equal(running.overflow, false);
  }
  await page.evaluate(async () => {
    await import('/src/styles/theme/dark.css');
    const group = document.createElement('section');
    group.id = 'dispatch-visual-review';
    group.style.cssText = 'width:640px;max-width:calc(100vw - 40px);padding:20px;box-sizing:border-box;background:var(--color-bg-primary);color:var(--color-text-primary)';
    document.body.append(group);
    for (const host of document.querySelectorAll('[id^="terminal-"]')) { host.style.width = '100%'; host.style.boxSizing = 'border-box'; group.append(host); }
  });
  for (const dark of [false, true]) {
    await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
    for (const width of [620, 360]) {
      await page.locator('#dispatch-visual-review').evaluate((element, width) => element.style.width = `${width}px`, width);
      await page.locator('#dispatch-visual-review').screenshot({ path: `/tmp/anywhere-dispatch-final-${dark ? 'dark' : 'light'}-${width}.png`, animations: 'disabled' });
      for (const id of ['done', 'failed', 'stopped', 'reused', 'live']) {
        const row = await page.locator(`#terminal-${id}`).evaluate(root => {
          const button = root.querySelector('button'), task = root.querySelector('.dispatch-row-task'), name = root.querySelector('.dispatch-row-agent-name');
          return { overflow: button.scrollWidth > button.clientWidth + 1, taskClipped: task.scrollWidth > task.clientWidth, agentVisible: name.clientWidth > 0 && name.scrollWidth <= name.clientWidth + 1,
            trailing: root.querySelectorAll('.sa-state, .sa-run-elapsed, .sa-run-todo').length };
        });
        assert.equal(row.overflow, false, `${id}: task row stays within ${width}px`);
        assert.equal(row.taskClipped, true, `${id}: the long task is clipped with an ellipsis at ${width}px`);
        assert.equal(row.agentVisible, true, `${id}: the agent name stays fully readable at ${width}px`);
        assert.equal(row.trailing, 0, `${id}: nothing trails the row in ${dark ? 'dark' : 'light'} ${width}px`);
      }
    }
  }
  await page.evaluate(() => { document.documentElement.classList.remove('dark'); for (const app of window.__terminalDispatch.apps) app.unmount(); document.querySelector('#dispatch-visual-review')?.remove(); });
  console.log('PASS terminal dispatch: one-line summary, magic wand, 16px avatar, clipped task with full tooltip, details arrow, re-dispatch stability and full detail payload');
  for (const [outcome, trigger, title] of [
    ['completed', 'manual', '上下文压缩完成'],
    ['failed', 'predictive', '上下文压缩失败'],
    ['interrupted', 'reactive', '上下文压缩已中断'],
  ]) {
    await render(`compact-${outcome}`, { outcome, trigger, summary: outcome === 'completed' ? '真实摘要正文' : null }, 'context.compaction');
    const row = page.locator(`#compact-${outcome}`).getByRole('button', { name: title, exact: true });
    await row.waitFor();
    assert.equal((await row.innerText()).trim(), title, 'the card shows no trigger label');
  }
  await page.locator('#compact-completed').getByRole('button', { expanded: false }).click();
  await page.locator('#compact-completed').getByText(/真实摘要正文/).waitFor();
  const skippedReason = 'Context fits within the reserve budget. Compaction was skipped.';
  await render('compact-skipped', {
    outcome: 'skipped',
    trigger: 'manual',
    request_id: 'compact-original',
    reason: skippedReason,
  }, 'context.compaction');
  const skipped = page.locator('#compact-skipped');
  for (const language of ['zh-CN', 'en', 'zh-CN']) {
    await page.evaluate(language => window.__setLocale(language), language);
    const title = language === 'en' ? skippedReason : '上下文未超出预留预算，已跳过压缩。';
    const skippedRow = skipped.getByRole('button', { name: title, exact: true });
    await skippedRow.waitFor();
    assert.equal((await skippedRow.innerText()).trim(), title);
    assert.equal(await skippedRow.isDisabled(), true);
  }
  console.log('PASS current dispatch and compaction: child details open, outcomes and summaries render, and the mounted skipped card follows locale changes');
  for (const name of ['Grep', 'Glob']) {
    for (const [index, path, label] of [
      [0, '/project/frontend/src', 'src'],
      [1, '/project/frontend/src/', 'src'],
      [2, 'C:\\project\\src\\', 'src'],
      [3, '/', '/'],
      [4, undefined, '当前工作目录'],
    ]) {
      const id = `search-scope-${name}-${index}`;
      const pattern = name === 'Grep' ? 'TODO|FIXME' : '**/*.test.ts';
      await render(id, { name, outcome: 'completed', arguments: { path, pattern }, message: { content: 'no matches' } });
      const search = page.locator(`#${id}`);
      const scope = search.getByLabel(`搜索范围：${path || '当前工作目录'}`, { exact: true });
      await scope.waitFor();
      assert.equal(await scope.innerText(), label);
      assert.equal(await scope.getAttribute('title'), path || '当前工作目录');
      await search.getByTitle(pattern, { exact: true }).waitFor();
      for (const width of [620, 440, 300]) {
        await search.evaluate((host, width) => { host.style.width = `${width}px`; }, width);
        assert.ok(await search.getByRole('button').evaluate(row => row.scrollWidth <= row.clientWidth + 1), `${name} scope and pattern must fit ${width}px`);
      }
    }
  }
  console.log('PASS search cards: Grep/Glob show explicit search paths or current-directory defaults alongside the pattern at all three widths');
  const waitIntent = '等待子代理完成全部依赖文档核对并汇报结果后继续处理后续任务'.repeat(5);
  await render('wait-long', { name: 'WaitMailbox', arguments: { wait_for: waitIntent, timeout_ms: 180000 }, wait_request: { deadline: Date.now() / 1000 + 180 } }, 'tool.dispatched');
  const waiting = page.locator('#wait-long');
  const waitRow = waiting.getByRole('button');
  await waiting.getByTitle(waitIntent, { exact: true }).waitFor();
  await waiting.scrollIntoViewIfNeeded();
  const hourglass = waiting.locator('.wait-hourglass');
  await page.waitForFunction(() => document.querySelector('#wait-long .wait-hourglass')?.classList.contains('is-flowing'));
  assert.equal(await waiting.locator('.tool-row-status-icon').count(), 0, 'waiting has no trailing loading icon');
  // Check the native CSS lifecycle before taking control of the animations to sample individual frames.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await hourglass.locator('.hourglass-grains').evaluate(el => getComputedStyle(el).display), 'none');
  assert.equal(await hourglass.evaluate(svg => svg.getAnimations({ subtree: true }).length), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { frames: [flowStart, flowMid, nearlyEmpty, flipping], outlineFits } = await hourglass.evaluate(svg => {
    const turn = svg.querySelector('.hourglass-turn');
    const viewport = svg.viewBox.baseVal;
    const [cx, cy] = getComputedStyle(turn).transformOrigin.split(' ').map(Number.parseFloat);
    const maxRadius = Math.min(cx - viewport.x, viewport.x + viewport.width - cx,
      cy - viewport.y, viewport.y + viewport.height - cy);
    const outlineFits = [...turn.querySelectorAll('path')].every(path => {
      const { stroke, strokeWidth } = getComputedStyle(path);
      if (stroke === 'none') return true;
      // Include the rounded stroke ends when checking the envelope throughout the turn.
      const { x, y, width, height } = path.getBBox();
      const dx = Math.max(Math.abs(x - cx), Math.abs(x + width - cx));
      const dy = Math.max(Math.abs(y - cy), Math.abs(y + height - cy));
      return Math.hypot(dx, dy) + Number.parseFloat(strokeWidth) / 2 <= maxRadius;
    });
    const animations = svg.getAnimations({ subtree: true });
    for (const animation of animations) animation.pause();
    const frames = [200, 600, 4200, 5700].map(time => {
      for (const animation of animations) animation.currentTime = time;
      return {
        upper: getComputedStyle(svg.querySelector('.hourglass-upper')).transform,
        lower: getComputedStyle(svg.querySelector('.hourglass-lower')).transform,
        grainY: new DOMMatrix(getComputedStyle(svg.querySelector('.hourglass-grain')).transform).f,
        turn: getComputedStyle(turn).transform,
      };
    });
    return { frames, outlineFits };
  });
  assert.notEqual(flowMid.upper, nearlyEmpty.upper, 'upper sand drains');
  assert.notEqual(flowMid.lower, nearlyEmpty.lower, 'lower sand accumulates');
  assert.ok(flowMid.grainY > flowStart.grainY, 'the grain moves downward during a pass');
  assert.notEqual(nearlyEmpty.turn, flipping.turn, 'empty hourglass turns for the next cycle');
  assert.ok(outlineFits, 'the full hourglass outline fits its icon slot throughout the turn');
  await waitRow.evaluate(row => {
    for (const animation of row.getAnimations({ subtree: true })) {
      animation.pause();
      const duration = animation.effect.getTiming().duration;
      if (typeof duration === 'number') animation.currentTime = duration / 8;
    }
  });
  for (const width of [620, 440, 300]) {
    await waiting.evaluate((host, width) => { host.style.width = `${width}px`; }, width);
    const bounds = await waitRow.evaluate(row => {
      const rect = row.getBoundingClientRect();
      const countdown = [...row.querySelectorAll('span')].find(el => /^剩余 \d+:\d+$/.test(el.textContent));
      const remaining = countdown?.getBoundingClientRect();
      return {
        fits: row.scrollWidth <= row.clientWidth + 1,
        countdownVisible: Boolean(remaining && remaining.left >= rect.left && remaining.right <= rect.right + 1 && countdown.scrollWidth <= countdown.clientWidth + 1),
      };
    });
    assert.ok(bounds.fits, `long wait description must fit the ${width}px host`);
    assert.ok(bounds.countdownVisible, `wait countdown must remain fully visible at ${width}px`);
    assert.equal(await waitRow.isDisabled(), true);
  }
  await waiting.screenshot({ path: '/tmp/anywhere-wait-hourglass.png' });
  console.log('PASS WaitMailbox: draining sand, falling grains, accumulation and flip; reduced motion; 620/440/300px countdown geometry without trailing loading');
  await page.evaluate(()=>{for(const dispose of window.__disposes.values())dispose();});
  assert.deepEqual(errors,[]);
  await exerciseDispatchStreaming(browser, origin);
  await exerciseAvatarIsolation(browser, origin);
} finally { await browser.close(); }
