import { test } from "@playwright/test";
// Real app startup and logout; all storage is an isolated Chromium profile and API/bridge fixtures.
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";
import { observationOpening } from "./fixtures/sessionObservation.mjs";
test.use({"locale":"zh-CN","colorScheme":"light"});
test("canonicalStorage", async ({ browser }) => {
  const origin = test.info().project.use.baseURL;
  for (const desktop of [false, true]) {
    // Each iteration runs on an isolated profile of its own and retires its document at the end (as
    // the pre-Test script did). Pages of one browser context share localStorage, so the desktop
    // iteration must not inherit the Web iteration's stored draft: that would satisfy its own
    // persistence check with data it never wrote.
    const context = await browser.newContext({ locale: "zh-CN", colorScheme: "light" });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const requests = [], errors = [];
    const connection = createEngineConnectionFixture('fixture-current-account');
    const bindSession = session => ({...session,binding_state:'bound',connection_id:connection.connection_id,product_id:connection.product_id,engine_session_id:session.id});
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(desktop => {
      const rawGet = Storage.prototype.getItem, rawSet = Storage.prototype.setItem, rawRemove = Storage.prototype.removeItem;
      const get = key => rawGet.call(localStorage,key), set = (key,value) => rawSet.call(localStorage,key,value);
      const old = { 'legacy.auth.token':'old-token', 'legacy-theme':'dark', 'legacy.draft.home':'旧用户草稿', 'anywhere.draft.home':'无owner公共草稿', 'legacy.sidebar.collapsed':'1', 'legacy.browser.viewport':'old-viewport', 'browser.autoFocus':'0', 'desktop.notify':'0', 'chat.workspace-split.width':'999', 'chat.side-dock.activeTab':'browser', 'anywhere.chat.workspace-split.fixture-session.width':'999', 'workspace.open-tabs.fixture-session':'{"files":[]}' };
      for (const [key,value] of Object.entries(old)) if (get(key)===null) set(key,value);
      window.__storageCalls = [];window.__oldValues = old;window.__rawGet = get;
      Storage.prototype.getItem = function(key) { window.__storageCalls.push({operation:'get',key});return rawGet.call(this,key); };
      Storage.prototype.setItem = function(key,value) { window.__storageCalls.push({operation:'set',key});return rawSet.call(this,key,value); };
      Storage.prototype.removeItem = function(key) { window.__storageCalls.push({operation:'remove',key});return rawRemove.call(this,key); };
      if (desktop) window.anywhereDesktop = {
        platform:'darwin',getFullscreen:async()=>false,onFullscreenChanged(){},onNotifyClicked(){},
        storageGet:key=>localStorage.getItem(key),storageSet:(key,value)=>{localStorage.setItem(key,value);return {status:'persisted'};},storageRemove:key=>{localStorage.removeItem(key);return {status:'persisted'};},
        browser:{guestSnapshot:async()=>({intents:[],states:[],surfaceRequests:[]}),onBrowserEvent(){},credentialList:async()=>[]},
      };
      const fetch = window.fetch.bind(window);window.__streamAgents = [];window.__identityStreams=[];
      window.__emitIdentity = (sid, data) => {
        for (const stream of window.__identityStreams.filter(item => item.sid === sid && !item.aborted)) stream.send(data);
      };
      window.fetch = async (input, init) => {
        if (new URL(String(input), location.href).pathname !== '/api/sessions/updates/subscribe') return fetch(input, init);
        const { session_id, agent_id, observation_cursor } = JSON.parse(init.body);
        if (observation_cursor !== `fixture-${session_id}-1`) throw new Error('Subscription must use its opening cursor');
        window.__streamAgents.push(agent_id);
        return new Response(new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            const emit = (event, data, id) => controller.enqueue(encoder.encode(
              `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            ));
            const stream = { sid: session_id, aid: agent_id, aborted: false,
              send: data => emit('update', data, crypto.randomUUID()) };
            window.__identityStreams.push(stream);
            emit('live_snapshot', { items: [] });
            init.signal?.addEventListener('abort', () => { stream.aborted = true; controller.close(); }, { once: true });
          },
        }), { headers: { 'Content-Type': 'text/event-stream' } });
      };
    }, desktop);
    let sessionsGate = null, releaseSessions;let serverSessions=[];
    await page.route('**/api/**', async route => {
      const req=route.request(),url=new URL(req.url());if(!url.pathname.startsWith('/api/'))return route.continue();
      const body=req.method()==='GET'?null:req.postDataJSON();requests.push({path:url.pathname,body,authorization:req.headers().authorization});
      const json=value=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
      const user={userId:'fixture-current-account',username:'fixture-current-account',displayName:'Current fixture account'};
      if(url.pathname==='/api/auth/me')return json({authEnabled:false,user});
      if(url.pathname==='/api/engine-connections')return json({connections:[connection]});
      if(url.pathname==='/api/sessions/status')return json({items:[],server_time:new Date().toISOString()});
      if(url.pathname==='/api/permission/presets')return json({presets:[]});
      if(url.pathname==='/api/devices')return json({items:[],default_device_id:null});
      if(url.pathname==='/api/devices/status')return json({devices:[],engine_reachable:true});
      if(url.pathname==='/api/settings')return json({});
      if(url.pathname==='/api/models/model-policy')return json([]);
      if(url.pathname==='/api/sessions/timeline/read')return json(observationOpening(body.session_id, body.agent_id));
      if(url.pathname==='/api/sessions/mark-read')return json({success:true});
      if(isSessionCatalogRequest(url.pathname)) {
        const items=sessionsGate ? await sessionsGate : serverSessions;
        return fulfillSessionCatalog(route,items.map(bindSession));
      }
      if(['/api/sessions','/api/projects','/api/providers','/api/models','/api/models/available','/api/tools','/api/skills'].includes(url.pathname))return json({items:[],total:0});
      return route.fulfill({status:501,body:'{}'});
    });
    await page.goto(`${origin}/#/`);
    await page.getByTitle('fixture-current-account',{exact:true}).waitFor();
    await page.locator('.cm-content[contenteditable="true"]').waitFor();
    await page.locator('.cm-content[contenteditable="true"] .cm-placeholder').waitFor();
    assert.equal(await page.getByText('旧用户草稿',{exact:true}).count(),0);
    assert.equal(await page.getByText('无owner公共草稿',{exact:true}).count(),0);
    assert.equal(await page.locator('html').evaluate(el=>el.classList.contains('dark')),false);
    assert.equal(requests.some(req=>req.authorization),false);
    await page.evaluate(async()=>{
      localStorage.setItem('anywhere.theme','dark');
      window.__draftCache = await import('/src/utils/useDraftCache.ts');
      window.__engineSelection = await import('/src/services/engineSelection.ts');
      if(window.__draftCache.captureDraftScope()?.owner!=='fixture-current-account')throw new Error('fixture account is not confirmed');
    });
    await page.waitForFunction(()=>window.__engineSelection.currentEngineNamespaceKey()!==null);
    await page.locator('.cm-content[contenteditable="true"]').fill('当前用户草稿');
    // The Home draft is persisted through the composer cache (tab state with images) under the current
    // account's private key; Home no longer writes the plain-text draft store. Wait for the typed text
    // itself to reach that record (the save is debounced), then read it back through the product's own
    // loader.
    await page.waitForFunction(()=>{const record=window.__rawGet('anywhere.composer.private.'+JSON.stringify([window.__draftCache.captureDraftScope().owner,'home']));return !!record&&JSON.parse(record).drafts.some(draft=>draft.text==='当前用户草稿');});
    assert.deepEqual(await page.evaluate(async()=>(await (await import('/src/utils/composerDraftCache.ts')).loadComposerDraftState('home',window.__draftCache.captureDraftScope()))?.drafts.map(draft=>draft.text)),['当前用户草稿']);
    assert.equal(await page.evaluate(()=>window.__rawGet('anywhere.draft.home')),'无owner公共草稿');
    await page.reload();await page.getByTitle('fixture-current-account',{exact:true}).waitFor();
    await page.getByText('当前用户草稿',{exact:true}).waitFor();
    assert.equal(await page.getByText('无owner公共草稿',{exact:true}).count(),0);
    assert.equal(await page.evaluate(()=>window.__rawGet('anywhere.draft.home')),'无owner公共草稿');
    assert.equal(await page.locator('html').evaluate(el=>el.classList.contains('dark')),true);
    assert.equal(requests.some(req=>req.authorization==='old-token'),false);
    await page.evaluate(()=>{Storage.prototype.setItem=function(){throw Object.assign(new Error('quota full'),{name:'QuotaExceededError'});};});
    await page.evaluate(async()=>{
      const globals=document.querySelector('#app').__vue_app__.config.globalProperties;
      globals.$pinia._s.get('auth').onUnauthorized();
      await globals.$router.push({name:'login'});
    });
    await page.waitForURL(`${origin}/#/login`);
    const isolated=await page.evaluate(()=>({calls:window.__storageCalls.filter(call=>Object.hasOwn(window.__oldValues,call.key)||call.key.includes('storage-migration')),old:Object.fromEntries(Object.keys(window.__oldValues).map(key=>[key,window.__rawGet(key)])),expected:window.__oldValues}));
    assert.deepEqual(isolated.calls,[]);assert.deepEqual(isolated.old,isolated.expected);
    if (!desktop) {
      sessionsGate = new Promise(resolve=>{releaseSessions=resolve;});
      const metadataRequest = page.waitForRequest(req=>new URL(req.url()).pathname==='/api/sessions/metadata');
      await page.goto(`${origin}/?canonical-chat=1#/chat/fixture-session`);
      await metadataRequest;
      assert.equal(await page.locator('.chat-view-root').count(),0,'the route waits for confirmed session ownership before mounting ChatView');
      assert.equal(requests.some(req=>req.path==='/api/sessions/timeline/read'),false);
      assert.deepEqual(await page.evaluate(()=>window.__streamAgents),[]);
      const timelineRequest = page.waitForRequest(req=>new URL(req.url()).pathname==='/api/sessions/timeline/read');
      releaseSessions([{id:'fixture-session',agent_id:'agent_default@fixture-current-account',title:'当前账户会话',group_name:null,project_path:null,pinned:0,archived:0,created_at:'',updated_at:''}]);
      await timelineRequest;
      await page.waitForFunction(()=>window.__streamAgents.includes('agent_default@fixture-current-account'));
      assert.ok(requests.filter(req=>req.path==='/api/sessions/timeline/read').every(req=>req.body.agent_id==='agent_default@fixture-current-account'));
      assert.ok((await page.evaluate(()=>window.__streamAgents)).every(id=>id==='agent_default@fixture-current-account'));
      assert.deepEqual(await page.evaluate(()=>window.__storageCalls.filter(call=>Object.hasOwn(window.__oldValues,call.key))),[]);
      await page.waitForFunction(()=>window.__identityStreams.filter(stream=>stream.sid==='fixture-session'&&!stream.aborted).length===1);
      const oldAgent = 'agent_default@fixture-current-account';
      const oldWait = {
        block_id: 'old-block', kind: 'approval', call_id: 'old-call', run_id: 'old-run', agent_id: oldAgent,
        deadline: null, reason: {}, request: {
          question: { kind: 'bash', params: { intent: '旧身份审批' } }, question_text: '旧身份审批',
          basis: { code: 'no_decision', params: {} }, why_text: 'fixture decision pending',
          tool: { name: 'Bash', title: 'Run Command', arguments: { command: 'pwd' } },
        },
      };
      const { snapshot } = observationOpening('fixture-session', oldAgent, {
        runId: 'old-run', agent: { rev: 2, suspended: true, last_title: '旧身份快照' }, pending: [oldWait],
      });
      snapshot.queued_inputs = [{ arrival: 1, kind: 'user_message', title: '', request_id: 'old-inbox', content: '旧身份未读输入' }];
      await page.evaluate(data => window.__emitIdentity('fixture-session', data), {
        snapshot,
        upsert_items: [{ item_id: 'old-answer', kind: 'assistant_message', agent_id: oldAgent,
          rev: 2, seq: 1, idx: 0, step: 1, text: '旧身份正文' }],
      });
      await page.getByText('旧身份正文',{exact:true}).waitFor();
      await page.getByText('是否允许执行命令：旧身份审批？',{exact:true}).waitFor();
      sessionsGate = new Promise(resolve=>{releaseSessions=resolve;});
      const secondMetadata = page.waitForRequest(req=>new URL(req.url()).pathname==='/api/sessions/metadata');
      await page.evaluate(()=>{void document.querySelector('#app').__vue_app__.config.globalProperties.$router.push({name:'chat',params:{sessionId:'second-session'}});});
      await secondMetadata;
      assert.equal(requests.some(req=>req.path==='/api/sessions/timeline/read'&&req.body.session_id==='second-session'),false);
      assert.equal(await page.getByText('旧身份正文',{exact:true}).count(),1,'pending ownership resolution retains the current view');
      serverSessions=[{id:'second-session',agent_id:'agent_default@second-current-account',title:'第二个当前会话',group_name:null,project_path:null,pinned:0,archived:0,created_at:'',updated_at:''}];
      releaseSessions(serverSessions);
      await page.waitForURL(url=>url.hash==='#/chat/second-session');
      await page.waitForFunction(()=>window.__identityStreams.filter(stream=>stream.sid==='fixture-session').every(stream=>stream.aborted));
      await page.getByText('旧身份正文',{exact:true}).waitFor({state:'hidden'});
      await page.getByText('是否允许执行命令：旧身份审批？',{exact:true}).waitFor({state:'hidden'});
      await page.getByText('旧身份未读输入',{exact:true}).waitFor({state:'hidden'});
      await page.locator('.cm-content[contenteditable="true"]').fill('新身份正在编辑的草稿');
      sessionsGate=null;
      await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').loadSessions(true));
      await page.waitForFunction(()=>window.__identityStreams.filter(stream=>stream.sid==='second-session'&&!stream.aborted).length===1);
      await page.getByText('新身份正在编辑的草稿',{exact:true}).waitFor();
      assert.ok(requests.filter(req=>req.path==='/api/sessions/timeline/read'&&req.body.session_id==='second-session').every(req=>req.body.agent_id==='agent_default@second-current-account'));
      await page.evaluate(() => window.__emitIdentity('second-session', {
        upsert_items: [{ item_id: 'new-answer', kind: 'assistant_message', agent_id: 'agent_default@second-current-account',
          rev: 2, seq: 1, idx: 0, step: 1, text: '新身份独立正文' }],
      }));
      await page.getByText('新身份独立正文',{exact:true}).waitFor();
      assert.equal(await page.getByText('旧身份正文',{exact:true}).count(),0);
    }
    assert.deepEqual(errors,[]);await closeFixturePage(page);await context.close();
  }
  console.log('PASS canonical user startup/storage: Web and desktop ignore untouched old values, restore current data and clear token under quota; ChatView waits for server identity before mounting and keeps the current view while the next binding resolves, then aborts the old shared stream and clears old message/inbox/approval facts; only the confirmed new agent resumes without resetting its draft; all fixtures isolated');
});
