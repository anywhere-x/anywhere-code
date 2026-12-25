// Exercise real HomeView / ChatView sends; intercept all API calls, never invoke a model.
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationOpening } from "./fixtures/sessionObservation.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { exerciseHtmlActions } from "./htmlActionChecks.browser.mjs";
import { exerciseEditResend } from "./editResend.browser.mjs";
import { exerciseAttachmentRoundtrip } from "./attachmentRoundtrip.browser.mjs";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9133";

async function measureComposer(editor) {
  return editor.evaluate(async content => {
    await document.fonts.ready;
    // Vue has rendered the expected action/placeholder before this call. Let CodeMirror's
    // scheduled measurement and the following browser layout finish, without a timed sleep.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = element => {
      if (!element) return null;
      const { top, height } = element.getBoundingClientRect();
      return { top, height };
    };
    const shell = content.closest('.chat-input-shell');
    const placeholder = content.querySelector('.cm-placeholder');
    const style = getComputedStyle(content);
    return {
      shell: rect(shell), footer: rect(shell.querySelector('.composer-footer')),
      content: rect(content), line: rect(content.querySelector('.cm-line')),
      placeholder: rect(placeholder),
      typography: { fontSize: style.fontSize, lineHeight: style.lineHeight },
    };
  });
}

function assertComposerStable(before, after, transition) {
  for (const region of ['shell', 'footer']) {
    for (const dimension of ['height', 'top']) {
      assert.ok(Math.abs(before[region][dimension] - after[region][dimension]) <= 0.5,
        `${transition}: ${region} ${dimension} must stay stable; ${JSON.stringify({ before, after })}`);
    }
  }
}
const model = {
  id: "permission-model", model: "fixture-model", provider_id: "fixture-provider",
  provider_type: "openai", provider_enabled: 1, enabled: 1, api_format: "chat",
  thinking_options: [{ value: "off", label: "不思考" }], input_types: ["text"],
  capabilities: { tool_calling: true, structured_output: false, reasoning: false },
};
const models = [model, { ...model, id: "second-model", model: "second-fixture" }];
const connection = createEngineConnectionFixture("fixture-current-user");
const binding = id => ({ id, binding_state: "bound", connection_id: connection.connection_id, deployment_id: connection.deployment_id, product_id: connection.product_id, engine_session_id: id });
const browser = await chromium.launch({ headless: true });
try {
  for (const preset of ["workspace_default"]) {
    const page = await browser.newPage({locale: "zh-CN"});
    page.setDefaultTimeout(10000);
    const calls = [], errors = [], accepted = new Set();
    let releaseImage, releaseSend; let gateImage = false, gateSend = false, imageStarted = false; let sendFails = false; let gateCreate = false, releaseCreate;
    const createIds=new Map();
    const sid = `permission-${preset}`;
    const agentId = "agent_default@fixture-current-user";
    page.on("pageerror", error => errors.push(error.message));
    const agent = {
      last_title: null, last_outcome: null, step: 0, config_request_id: null,
      model: { id: model.id, name: model.model, provider: "openai-chat", thinking_level: "off" },
      permission: { preset, presence: "attended", attitude: "cautious" },
      workspace: { id: "local", cwd: "/fixture", list: [{ id: "local", cwd: "/fixture", device: "local" }, { id: "B", cwd: "/work/B", device: "local" }, { id: "C", cwd: "/work/C", device: "local" }] },
      last_call: null, todos: [],
    };
    await installObservationFixture(page, [sid, "B", "new-2"].map(id => observationOpening(id, agentId, { agent })));
    await page.addInitScript(({ preset, model, permissionPolicy }) => {
      if (window !== window.top) return;
      window.__emitAgent = (sid, configRequestId, workspace, permission = preset) => {
        window.__observationFixture.agent(sid, {
          config_request_id: configRequestId, workspace, permission: { ...permissionPolicy, preset: permission },
        });
      };
      localStorage.setItem("anywhere.selection.modelId", model.id);
      localStorage.setItem("anywhere.selection.thinking", "off");
      localStorage.setItem("anywhere.selection.permission", preset);
    }, { preset, model, permissionPolicy: agent.permission });
    await page.route("**/api/**", async route => {
      const request = route.request(), url = new URL(request.url());
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const body = request.method() === "GET" ? null : request.postDataJSON();
      calls.push({ path: url.pathname, body });
      const json = value => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
      if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "fixture-current-user", username: "fixture-current-user", displayName: "fixture-current-user" } });
      if (url.pathname === "/api/engine-connections") return json({ connections: [connection] });
      if (url.pathname === "/api/sessions/create") {
        if(gateCreate) await new Promise(resolve=>{releaseCreate=resolve;});
        if(!createIds.has(body.request_id))createIds.set(body.request_id,createIds.size ? `new-${createIds.size+1}` : sid);
        return json(binding(createIds.get(body.request_id)));
      }
      if (url.pathname === "/api/files/get") {
        if (request.resourceType() === "fetch") imageStarted = true;
        if (gateImage && request.resourceType() === "fetch") await new Promise(resolve => { releaseImage = resolve; });
        return route.fulfill({ contentType:"image/png", body:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=", "base64") });
      }
      if (url.pathname === "/api/sessions/chat") {
        if (body.recover) {
          const requestId = body.recover.request_id;
          assert.deepEqual(body, { session_id: body.session_id, recover: { request_id: requestId } });
          assert.ok(accepted.has(requestId), "recovery queries the original accepted input");
          if (sendFails) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({
            error: "The input is not visible yet", code: "SUBMISSION_UNDETERMINED", request_id: requestId,
            reason: "not_found", retryable: false,
          }) });
          return json({ status: "delivered", request_id: requestId, recovered: true });
        }
        assert.ok(body.request_id);
        if (gateSend) await new Promise(resolve => { releaseSend = resolve; });
        if (body.permission?.mode !== undefined) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "permission 不支持字段 mode", code: "INVALID_CONFIG" }) });
        const duplicate = accepted.has(body.request_id);
        accepted.add(body.request_id);
        if (sendFails && body.content === homeSource) {
          // The first screen already includes this input when the lost response
          // sends HomeView to the newly created session.
          await page.evaluate(({ sid, agentId, requestId, content }) => {
            window.__observationFixture.queue(sid, [], [{
              item_id: "home-consumed-input", kind: "input", rev: 2, seq: 2, idx: 0, agent_id: agentId,
              request_id: requestId, input: { kind: "message", text: content },
            }]);
          }, { sid, agentId, requestId: body.request_id, content: body.content });
        }
        if (sendFails) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "投递后回包丢失", code: "ENGINE_UNAVAILABLE", retryable: true }) });
        return json({ status: duplicate ? "already_delivered" : "delivered" });
      }
      if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, calls.some(call => call.path === "/api/sessions/create") ? [...createIds.values(),"B"].map(id=>({ ...binding(id), agent_id: agentId, title: id === "B" ? "B-session" : "权限回归", model_id: model.id, group_name: null, project_path: "/fixture", project_id: null, pinned: 0, archived: 0, created_at: "", updated_at: "" })) : []);
      if (url.pathname === "/api/sessions/status") return json({ items: calls.some(call => call.path === "/api/sessions/create") ? [...createIds.values(),"B"].map(id => idleSessionStatus({ id, agent_id: agentId })) : [], server_time: new Date().toISOString() });
      if (url.pathname === "/api/sessions/mark-read") return json({ success: true });
      if (url.pathname === "/api/models/available" || url.pathname === "/api/models") return json({ items: models });
      if (url.pathname === "/api/models/model-policy") return json([]);
      if (url.pathname === "/api/permission/presets") return json({ presets: [] });
      if (url.pathname === "/api/devices") return json({ items: [{ device_id: "local", name: "本机", type: "local", enabled: true, config: { root_path: "/fixture" } }], default_device_id: "local" });
      if (url.pathname === "/api/devices/status") return json(createDeviceStatusFixture([{ device_id: "local", type: "local", root_path: "/fixture", capabilities: {} }]));
      if (url.pathname === "/api/settings") return json({});
      if (["/api/projects", "/api/providers", "/api/tools", "/api/skills"].includes(url.pathname)) return json({ items: [] });
      return route.fulfill({ status: 501, body: "{}" });
    });
    await page.goto(`${origin}/#/`);
    sendFails=true;
    const homeEditor=page.locator(".home-view .cm-content[contenteditable=true]");
    const homeSource = '    @cmd[compact]\n    首页首条消息';
    await homeEditor.fill(homeSource);
    await Promise.all([page.waitForResponse(response=>response.url().endsWith('/api/sessions/chat')),page.getByRole("button",{name:"发送 (Enter)",exact:true}).click()]).catch(async error => {
      console.error({ homeText: await homeEditor.innerText(), visibleText: await page.locator('body').innerText(), calls, errors });
      throw error;
    });
    await page.getByText("无法连接引擎，请检查网络和地址后重试。", { exact: true }).last().waitFor();
    await page.waitForURL(`**/#/chat/${sid}`);
    await page.getByText("正在载入会话…", { exact: true }).waitFor({ state: "hidden" });
    await page.getByText("fixture-model", { exact: true }).waitFor();
    await page.waitForFunction(sid => window.__observationFixture.allSubscriptions.some(({ id }) => id === sid), sid);
    const firstMessage = page.getByRole("group", { name: "用户消息", exact: true })
      .filter({ hasText: "首页首条消息" });
    await firstMessage.waitFor();
    assert.equal(await firstMessage.count(), 1);
    const openingCursor = await page.evaluate(sid =>
      window.__observationFixture.allSubscriptions.find(({ id }) => id === sid).cursor, sid);
    assert.equal(openingCursor, `fixture-${sid}-2`);
    const homePosts = calls.filter(call => call.path === "/api/sessions/chat");
    assert.equal(homePosts.length, 1, "opening the new session must not send or query the input again");
    assert.equal(calls.filter(call => call.path === "/api/sessions/create").length, 1);
    const first = homePosts[0].body;
    assert.deepEqual(first.permission, { preset }, "HomeView must send the current permission preset");
    assert.equal(first.content, homeSource, "Home preserves indented code through the shared composer");
    assert.equal(first.command, undefined, "Home code example must not become a compact command");
    assert.equal(await page.getByRole("dialog").count(), 0);
    sendFails = false;
    const editor = page.locator(".chat-view-root .cm-content[contenteditable=true]");
    await editor.locator('.cm-placeholder').waitFor({ state: 'visible' });
    const geometry = { idleEmpty: await measureComposer(editor) };
    const composer = await page.locator(".chat-view-root .message-composer").boundingBox();
    assert.ok(Math.abs(geometry.idleEmpty.shell.top - composer.y) <= 0.5, "an idle chat has no empty panel row above the input");
    await editor.fill("会话内后续消息");
    await page.getByRole('button', { name: '发送 (Enter)', exact: true }).waitFor();
    geometry.idleText = await measureComposer(editor);
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/sessions/chat")),
      page.getByRole("button", { name: "发送 (Enter)", exact: true }).click(),
    ]).catch(async error => { console.error({ text: await page.locator("body").innerText(), calls, errors }); throw error; });

    // Running replies keep Stop for an empty draft, but both click and Enter can send a new message.
    await page.evaluate(sid => {
      window.__observationFixture.agent(sid, { status: 'running', run_id: 'composer-running' });
    }, sid);
    const stopButton = page.getByRole('button', { name: '终止当前回复', exact: true });
    await stopButton.waitFor();
    const stopBounds = await stopButton.boundingBox();
    assert.deepEqual([stopBounds.width, stopBounds.height], [24, 24], 'stop is smaller than send');
    await editor.fill('   ');
    await stopButton.waitFor();
    await editor.fill('');
    await editor.locator('.cm-placeholder').waitFor({ state: 'visible' });
    geometry.runningEmpty = await measureComposer(editor);
    for (const method of ['click', 'enter']) {
      const source = `运行中继续发送-${method}`;
      await editor.fill(source);
      const sendButton = page.getByRole('button', { name: '发送 (Enter)', exact: true });
      await sendButton.waitFor();
      const sendBounds = await sendButton.boundingBox();
      assert.deepEqual([sendBounds.width, sendBounds.height], [28, 28], 'send is 28px during a reply');
      assert.equal(await stopButton.count(), 0, 'sendable content replaces Stop while running');
      geometry[`${method}Text`] = await measureComposer(editor);
      await editor.fill('');
      await stopButton.waitFor();
      await editor.locator('.cm-placeholder').waitFor({ state: 'visible' });
      geometry[`${method}Cleared`] = await measureComposer(editor);
      await editor.fill(source);
      const posted = page.waitForRequest(request => new URL(request.url()).pathname === '/api/sessions/chat');
      await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/chat'),
        method === 'click' ? sendButton.click() : editor.press('Enter'),
      ]);
      assert.equal((await posted).postDataJSON().content, source);
      await editor.locator('.cm-placeholder').waitFor({ state: 'visible' });
      await stopButton.waitFor();
      if (method === 'enter') {
        await page.waitForFunction(() => document.activeElement?.matches('.chat-view-root .cm-content'));
      }
      geometry[`${method}Sent`] = await measureComposer(editor);
    }
    console.log('Composer geometry:', JSON.stringify(geometry));
    assertComposerStable(geometry.idleEmpty, geometry.idleText, 'idle empty → single line');
    for (const method of ['click', 'enter']) {
      assertComposerStable(geometry.runningEmpty, geometry[`${method}Text`], `running empty → single line (${method})`);
      assertComposerStable(geometry[`${method}Text`], geometry[`${method}Cleared`], `running single line → cleared (${method})`);
      assertComposerStable(geometry.runningEmpty, geometry[`${method}Sent`], `running empty → sent (${method})`);
    }
    assert.equal(calls.filter(call => call.path === '/api/sessions/interrupt').length, 0, 'sending while running never interrupts the reply');
    await page.evaluate(sid => {
      window.__observationFixture.agent(sid, { status: 'idle' });
    }, sid);

    // Real composer -> immutable send intent -> API: prose command positions execute, while
    // examples and reference payloads remain ordinary messages with byte-for-byte content.
    for (const [source, instruction] of [
      ['压缩ba @cmd[compact]', '压缩ba'],
      ['前文 @cmd[compact] 后文', '前文  后文'],
      ['第一段\n\n@cmd[compact]\n\n最后一段', '第一段\n\n\n\n最后一段'],
      ['`@cmd[compact]`', null],
      ['```text\n@cmd[compact]\n```', null],
      ['    @cmd[compact]', null],
      ['\t@cmd[compact]', null],
      ['\n    @cmd[compact]\n', null],
      ['  保留正文首尾空格  ', null],
      ['[example](file://local/tmp/@cmd[compact])', null],
      ['@skill[example @cmd[compact]]', null],
      ['@element[button "@cmd[compact]"]', null],
      ['@content[local:/tmp/example.md:#"selected @cmd[compact]"]', null],
      ['`@cmd[compact]` 正文 @cmd[compact] 后文', '`@cmd[compact]` 正文  后文'],
    ]) {
      await editor.fill(source.startsWith('\n') ? source.slice(1) : source);
      // contenteditable.fill drops a leading empty line; insert it through the real editor.
      if (source.startsWith('\n')) {
        await editor.press('ControlOrMeta+Home');
        await editor.press('Shift+Enter');
      }
      const posted = page.waitForRequest(request => new URL(request.url()).pathname === '/api/sessions/chat');
      await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/chat'),
        page.getByRole('button', { name: '发送 (Enter)', exact: true }).click(),
      ]);
      const payload = (await posted).postDataJSON();
      assert.equal(payload.content, instruction ?? source, source);
      assert.deepEqual(payload.command, instruction === null ? undefined : { name: 'compact', instruction }, source);
    }

    await page.evaluate(() => {
      const store=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app');
      const caches=store.$id;
      Object.defineProperty(window, '__chat', { configurable: true, get: () => document.querySelector('.chat-view-root').__vueParentComponent });
      window.__store=store;
    });

    // A starts importing before any send; B must never receive A's delayed file.
    await page.evaluate(() => {
      const nativeRead = FileReader.prototype.readAsDataURL;
      window.__heldImages = [];
      FileReader.prototype.readAsDataURL = function(file) {
        if (!file.name?.startsWith('held-')) return nativeRead.call(this, file);
        const reader = this;
        window.__heldImages.push({ release: () => new Promise(resolve => {
          reader.addEventListener('loadend', resolve, { once: true });
          nativeRead.call(reader, file);
        }) });
      };
      window.__imageFixture = name => new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII='), char => char.charCodeAt(0))], name, {type:'image/png'});
      const oversized = new File([new Uint8Array(21 * 1024 * 1024)], 'too-large.png', {type:'image/png'});
      window.__oldImageImport = window.__chat.setupState.onPasteImages([window.__imageFixture('held-A-private.png'), oversized]);
    });
    await page.waitForFunction(() => window.__heldImages.length === 1);
    await page.evaluate(() => window.__store.selectSession('B'));
    await page.waitForURL('**/#/chat/B');
    await page.getByText('正在载入会话…',{exact:true}).waitFor({state:'hidden'});
    await page.evaluate(async () => {
      await window.__chat.setupState.onPasteImages([window.__imageFixture('B-screenshot.png')]);
      await window.__heldImages[0].release();
      await window.__oldImageImport;
    });
    assert.deepEqual(await page.evaluate(() => window.__chat.setupState.snapshotPendingImages().map(image => image.name)), ['B-screenshot.png']);
    assert.equal(await page.getByText('最多 10 张图片，单张不超过 20MB、合计不超过 50MB',{exact:true}).count(), 0, 'old rejected file must not notify B');
    await editor.fill('B-ONLY-OWN-IMAGE');
    await Promise.all([page.waitForResponse(response=>response.url().endsWith('/api/sessions/chat')&&response.request().postDataJSON().content==='B-ONLY-OWN-IMAGE'),page.getByRole('button',{name:'发送 (Enter)',exact:true}).click()]);
    const imported = calls.find(call=>call.path==='/api/sessions/chat'&&call.body.content==='B-ONLY-OWN-IMAGE').body;
    assert.equal(imported.session_id,'B');
    assert.deepEqual(imported.images.map(image=>image.name), ['B-screenshot.png']);
    await page.evaluate(sid => window.__store.selectSession(sid), sid);
    await page.waitForURL(`**/#/chat/${sid}`);
    await page.getByText('正在载入会话…',{exact:true}).waitFor({state:'hidden'});
    assert.deepEqual(await page.evaluate(() => window.__chat.setupState.snapshotPendingImages()), []);

    // The engine accepted the input but the response was lost. An explicit retry observes the same input.
    sendFails = true;
    await editor.fill("DELIVER-ONCE");
    gateSend = true;
    const postedByEnter = page.waitForRequest(request => request.url().endsWith("/api/sessions/chat") && request.postDataJSON().content === "DELIVER-ONCE");
    await editor.press("Enter");
    await postedByEnter;
    const preparing = page.getByRole("status").filter({ hasText: "正在准备资源" });
    try {
      await preparing.waitFor();
      const visibleFraction = await preparing.evaluate(element => new Promise(resolve => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve(entry.intersectionRatio);
        });
        observer.observe(element);
      }));
      assert.ok(visibleFraction > 0.99, "the preparation status is visible beyond the composer scrollport");
      await page.locator(".chat-view-root .cm-placeholder").waitFor();
      assert.equal(await page.getByText("DELIVER-ONCE", { exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => document.activeElement?.matches(".chat-view-root .cm-content")), false);
      assert.ok(await page.getByTitle("选择文件", { exact: true }).first().isEnabled());
      await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("en"));
      await page.getByRole("status").filter({ hasText: "Preparing resources" }).waitFor();
    } finally {
      await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("zh-CN"));
      gateSend = false;
      releaseSend();
    }
    await page.getByText("投递后回包丢失", { exact: true }).last().waitFor();
    await preparing.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches('.chat-view-root .cm-content'));
    assert.equal(await editor.innerText(), "DELIVER-ONCE");
    await page.evaluate(async () => {
      const oversized = new File([new Uint8Array(21 * 1024 * 1024)], 'rejected-before-retry.png', {type:'image/png'});
      await window.__chat.setupState.onPasteImages([oversized]);
    });
    await page.getByText('最多 10 张图片，单张不超过 20MB、合计不超过 50MB',{exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__chat.setupState.snapshotPendingImages()), []);
    const submission = calls.find(call => call.path === "/api/sessions/chat" && call.body.content === "DELIVER-ONCE");
    const stableId = submission.body.request_id;
    const [pendingObservation] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/sessions/chat") && response.request().postDataJSON().recover?.request_id === stableId),
      page.getByRole("button", { name: "发送 (Enter)", exact: true }).click(),
    ]);
    assert.equal(pendingObservation.status(), 409);
    assert.deepEqual(pendingObservation.request().postDataJSON(), { session_id: sid, recover: { request_id: stableId } });
    assert.equal(await page.getByRole("dialog").count(), 0);
    sendFails = false;
    // Allow the existing SSE subscription to deliver the queued and consumed facts without another send.
    await page.evaluate(({ sid, requestId }) => window.__observationFixture.queue(sid, [
      { arrival: 1, kind: 'user_message', title: '', content: 'DELIVER-ONCE', request_id: requestId },
    ]), { sid, requestId: stableId });
    await page.getByRole('group',{name:'未读用户消息',exact:true}).getByText('DELIVER-ONCE',{exact:true}).waitFor();
    await page.evaluate(({ sid, agentId, requestId }) => window.__observationFixture.queue(sid, [], [{
      item_id: 'consumed-input', kind: 'input', rev: 11, seq: 10, idx: 0, agent_id: agentId,
      request_id: requestId, inbox_arrival: 1, input: { kind: 'message', text: 'DELIVER-ONCE' },
    }]), { sid, agentId, requestId: stableId });
    await page.getByRole('group',{name:'未读用户消息',exact:true}).waitFor({state:'hidden'});
    const confirmedMessage = page.getByRole('group',{name:'用户消息',exact:true}).getByText('DELIVER-ONCE',{exact:true});
    await confirmedMessage.waitFor();
    assert.equal(await confirmedMessage.count(), 1);
    assert.equal(calls.filter(call => call.path === "/api/sessions/chat" && call.body.content === "DELIVER-ONCE").length, 1);
    // Hold A's successful send response; switch session and type B's draft before it arrives.
    gateSend=true;
    await editor.fill("A-SLOW-SEND");
    const sendStarted=page.waitForRequest(request=>request.url().endsWith('/api/sessions/chat')&&request.postDataJSON().content==='A-SLOW-SEND');
    await page.getByRole("button",{name:"发送 (Enter)",exact:true}).click();
    await sendStarted;
    await editor.fill("A-NEW-DRAFT-WHILE-SENDING");
    await page.evaluate(async () => {
      window.__store.selectSession('B');
    });
    await page.waitForURL('**/#/chat/B');
    await page.getByText("正在载入会话…",{exact:true}).waitFor({state:'hidden'});
    await editor.fill("B-UNSENT-DRAFT");
    const sendFinished=page.waitForResponse(response=>response.url().endsWith('/api/sessions/chat')&&response.request().postDataJSON().content==='A-SLOW-SEND');
    releaseSend(); await sendFinished;
    assert.ok((await editor.innerText()).includes("B-UNSENT-DRAFT"));
    gateSend=false;
    // Hold image conversion before the POST, then switch away from the owning chat.
    await page.evaluate(() => { window.__chat.setupState.onModelSwitch('second-model'); window.__chat.setupState.onPermissionChange('readonly_deny'); window.__store.setActiveWorkspace('B'); window.__chat.setupState.replacePendingImages([{id:'remote-image',name:'a.png',media_type:'image/png',location:{deviceId:'local',path:'/fixture/a.png'}}]); });
    await editor.fill("B-TEXT-WITH-IMAGE");
    gateImage=true;
    const imageRead=page.waitForRequest(request=>request.url().includes('/api/files/get')&&request.resourceType()==='fetch');
    await page.getByRole("button",{name:"发送 (Enter)",exact:true}).click();
    await imageRead;
    await page.evaluate(()=>window.__store.selectSession('permission-workspace_default'));
    await page.waitForURL('**/#/chat/permission-workspace_default');
    await page.getByText("正在载入会话…",{exact:true}).waitFor({state:'hidden'});
    assert.ok((await editor.innerText()).includes("A-NEW-DRAFT-WHILE-SENDING"));
    await page.evaluate(()=>{window.__chat.setupState.onModelSwitch('permission-model');window.__chat.setupState.onPermissionChange('full_auto');});
    const imageFinished=page.waitForResponse(response=>response.url().endsWith('/api/sessions/chat')&&response.request().postDataJSON().content==='B-TEXT-WITH-IMAGE');
    releaseImage(); await imageFinished;
    const imagePost=calls.find(call=>call.path==="/api/sessions/chat"&&call.body.content==="B-TEXT-WITH-IMAGE").body;
    assert.equal(imagePost.session_id,"B"); assert.ok(imagePost.request_id); assert.equal(imagePost.images.length,1);
    assert.equal(imagePost.model_id,'second-model');assert.equal(imagePost.permission.preset,'readonly_deny');assert.equal(imagePost.active_workspace_id,'B');
    assert.deepEqual(errors,[]);
    const spaces=['A','B','C'].map(id=>({id,device:'local',cwd:'/work/'+id,name:id}));
    await page.evaluate(({sid,spaces})=>window.__emitAgent(sid,'old',{id:'A',cwd:'/work/A',list:spaces}),{sid,spaces});
    await page.waitForFunction(()=>window.__store.currentWorkspaceId==='A');
    await page.evaluate(()=>window.__store.setActiveWorkspace('B'));
    await page.evaluate(({sid,spaces})=>{window.__emitAgent(sid,'old',{id:'B',cwd:'/work/B',list:spaces});window.__emitAgent(sid,'old',{id:'C',cwd:'/work/C',list:spaces});},{sid,spaces});
    assert.equal(await page.evaluate(()=>window.__store.currentWorkspaceId),'B');
    await editor.fill('CONFIG-CONFIRM');
    let posted=page.waitForRequest(request=>request.url().endsWith('/api/sessions/chat')&&request.postDataJSON().content==='CONFIG-CONFIRM');
    await page.getByRole('button',{name:'发送 (Enter)',exact:true}).click();
    const submit=(await posted).postDataJSON();
    await page.evaluate(({sid,spaces,id,preset})=>window.__emitAgent(sid,id,{id:'C',cwd:'/work/C',list:spaces},preset),{sid,spaces,id:submit.request_id,preset:submit.permission.preset});
    await page.waitForFunction(()=>window.__store.currentWorkspaceId==='C');
    await page.evaluate(()=>window.__store.setActiveWorkspace('B'));
    await editor.fill('OLD-CONFIG-CONFIRM');
    posted=page.waitForRequest(request=>request.url().endsWith('/api/sessions/chat')&&request.postDataJSON().content==='OLD-CONFIG-CONFIRM');
    await page.getByRole('button',{name:'发送 (Enter)',exact:true}).click();
    const old=(await posted).postDataJSON();
    await page.evaluate(()=>window.__store.setActiveWorkspace('C'));
    await page.evaluate(({sid,spaces,id,preset})=>window.__emitAgent(sid,id,{id:'B',cwd:'/work/B',list:spaces},preset),{sid,spaces,id:old.request_id,preset:old.permission.preset});
    assert.equal(await page.evaluate(()=>window.__store.currentWorkspaceId),'C');
    // Home creates before first send: once a user leaves Home, its late completion must not navigate/clear the new chat.
    await page.getByRole('button', { name: '新建任务', exact: true }).click();
    await page.waitForURL('**/#/');
    // Home asynchronously reloads the selected engine's devices after leaving the chat.
    const home = page.locator('.home-view');
    const projectPicker = home.getByRole('button', { name: '选择项目：本机 · 无项目', exact: true });
    await projectPicker.getByTitle('已启用', { exact: true }).waitFor();
    await page.evaluate(() => {
      const homeView = document.querySelector('.home-root').__vueParentComponent.setupState;
      window.__homeImageImport = homeView.onPasteImages([window.__imageFixture('held-home-private.png')]);
    });
    await page.waitForFunction(() => window.__heldImages.length === 2);
    await home.locator('.cm-content[contenteditable=true]').fill('HOME-LATE-CREATE');
    gateCreate = true;
    const creationStarted = page.waitForRequest(request => request.url().endsWith('/api/sessions/create'));
    const awaitSendCompletion = page.evaluate(async () => {
      const homeView = document.querySelector('.home-root').__vueParentComponent.setupState;
      await homeView.handleSend('HOME-LATE-CREATE');
    });
    await Promise.race([creationStarted, awaitSendCompletion.then(async () => {
      assert.fail(`Home send ended before session creation: ${await page.locator('body').innerText()}`);
    })]);
    await page.evaluate(()=>window.__store.selectSession('B'));
    await page.waitForURL('**/#/chat/B');
    await page.getByText('正在载入会话…',{exact:true}).waitFor({state:'hidden'});
    await page.evaluate(async () => { await window.__heldImages[1].release(); await window.__homeImageImport; });
    assert.ok(!(await page.evaluate(() => window.__chat.setupState.snapshotPendingImages().map(image=>image.name))).includes('held-home-private.png'));
    await editor.fill('B-DRAFT-DURING-CREATE');
    releaseCreate();
    await awaitSendCompletion;
    assert.match(page.url(),/#\/chat\/B$/);
    assert.ok((await editor.innerText()).includes('B-DRAFT-DURING-CREATE'));
    const lateHome=calls.find(call=>call.path==='/api/sessions/chat'&&call.body.content==='HOME-LATE-CREATE').body;
    assert.equal(lateHome.session_id,'new-2');
    await exerciseHtmlActions(page, "B", agentId, calls);
    await page.close();
    console.log("PASS actual Home and ChatView intents: stable retry ID/config, old response cannot erase new session draft, slow image retains source session/model/preset/workspace, actual SSE config_request_id confirms only submitted choices and old acknowledgements preserve new overlays; pending/SSE consumes the same identity and late Home creation cannot steal navigation");
  }
  await exerciseEditResend(browser, origin);
  await exerciseAttachmentRoundtrip(browser, origin);
} finally { await browser.close(); }
