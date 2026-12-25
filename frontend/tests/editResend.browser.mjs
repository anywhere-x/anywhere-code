// Real inline editor -> rollback -> send. Every transport is a local fixture.
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationItem, observationOpening } from './fixtures/sessionObservation.mjs';
import assert from 'node:assert/strict';

export async function exerciseEditResend(browser, origin) {
  const page = await browser.newPage({locale: "zh-CN"});
  page.setDefaultTimeout(12000);
  const calls = [], errors = [], accepted = new Set(), rewinds = new Map(), rewindReplays = [];
  const agentId='agent_default@fixture-edit-user';
  const serverSessions=['source','B'].map(id=>({id,binding_state:'bound',connection_id:'edit-fixture',deployment_id:'edit-deployment',product_id:'edit-product',engine_session_id:id,agent_id:agentId,title:id,model_id:'edit-model',group_name:null,project_path:'/fixture',project_id:null,pinned:0,archived:0,created_at:'',updated_at:''}));
  let sendFails = true, rollbackFails = false, gateRollback = false, releaseRollback, loseRollbackReply = false;
  let historyId = 'old-input', historyVisible = true;
  let historyContent = 'OLD USER MESSAGE', historyCompaction = false;
  const model = { id: 'edit-model', model: 'edit-fixture', provider_id: 'fixture-provider', provider_type: 'openai', provider_enabled: 1, enabled: 1, api_format: 'chat', thinking_options: [{value:'off',label:'不思考'}], input_types: ['text'], capabilities: {tool_calling:true,structured_output:false,reasoning:false} };
  const agent = {rev:1,status:'idle',run_id:null,last_title:null,last_outcome:null,suspended:false,step:0,stage:null,tool_sources:[],config_request_id:null,model:{id:model.id,name:model.model,provider:'openai-chat',thinking_level:'off'},permission:{preset:'workspace_default',presence:'attended',attitude:'cautious'},workspace:{id:'local',cwd:'/fixture',list:[{id:'local',cwd:'/fixture',device:'local'}]},context_usage:null,last_call:null,todos:[]};
  const item = (key,kind,payload,seq,run=null) => ({entry_key:key,kind,payload,seq,idx:0,last_seq:seq,run_id:run,step:null,rev:1});
  const run = () => item('edit-run','run',{trigger_entry_key:'edit-input',trigger:{kind:'user',request_id:historyId},outcome:'completed',started_at:2,ended_at:9,rewind_to_seq:0,rewind_checkpoint_id:"fixture-edit-checkpoint",fork_to_seq:9},2,'edit-run');
  const metadata = { source: 'product-defined', nested: { values: [null, false, 3, '备注'] } };
  const source = () => item('edit-input','input.received',{request_id:historyId,metadata,compaction_intent:historyCompaction,messages:[{role:'user',content:historyContent}]},1,"edit-run");
  const answer = item('edit-answer','model.call.content',{content:'OLD ANSWER'},8,'edit-run');
  page.on('pageerror', error => errors.push(error.message));
  await installObservationFixture(page);
  await page.addInitScript(model => {
    localStorage.setItem('anywhere.selection.modelId',model.id);
    localStorage.setItem('anywhere.selection.thinking','off');
    localStorage.setItem('anywhere.selection.permission','workspace_default');
  }, model);
  await page.route('**/api/**', async route => {
    const request=route.request(), path=new URL(request.url()).pathname;
    if(!path.startsWith('/api/'))return route.continue();
    const body=request.method()==='GET'?null:request.postDataJSON();
    calls.push({path,body});
    const json=(value,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)});
    if(path==='/api/auth/me')return json({authEnabled:false,user:{userId:'fixture-edit-user',username:'fixture-edit-user',displayName:'Fixture'}});
    if(path==='/api/engine-connections')return json({connections:[{connection_id:'edit-fixture',owner_user_id:'fixture-edit-user',name:'Edit fixture',kind:'builtin_local',endpoint:'http://127.0.0.1:65530',deployment_id:'edit-deployment',product_id:'edit-product',connection_revision:'1',product_auth_version:'1',product_key_version:'1',state:'active',credential_configured:true,configuration_sharing_allowed:true,created_at:'',updated_at:''}]});
    if(isSessionCatalogRequest(path))return fulfillSessionCatalog(route,serverSessions);
    if (path === '/api/sessions/timeline/read') {
      assert.equal(body.before, undefined);
      if (body.run_id) {
        assert.deepEqual(body, { session_id: 'source', run_id: 'edit-run' });
        return json({
          run: observationItem(run(), agentId),
          items: [source(), answer].map(entry => observationItem(entry, agentId)),
        });
      }
      const items = historyVisible && body.session_id === 'source'
        ? [source(), run(), answer].map(entry => observationItem(entry, agentId)) : [];
      return json(observationOpening(body.session_id, agentId, { agent, items }));
    }
    if(path==='/api/sessions/rollback'){
      if(rollbackFails)return json({error:'FIXTURE ROLLBACK FAILED',code:'ENGINE_UNAVAILABLE',retryable:true},503);
      assert.deepEqual(body, { session_id: "source", checkpoint_id: "fixture-edit-checkpoint", request_id: body.request_id });
      const existing = rewinds.get(body.request_id);
      if (existing) {
        rewindReplays.push(existing);
        return json(existing);
      }
      const receipt = { status: "rewound", session_id: body.session_id, request_id: body.request_id };
      rewinds.set(body.request_id, receipt);historyVisible=false;
      if(gateRollback)await new Promise(resolve=>{releaseRollback=resolve;});
      if(loseRollbackReply){loseRollbackReply=false;return json({error:'FIXTURE ROLLBACK RESPONSE LOST',code:'ENGINE_UNAVAILABLE',retryable:true},502);}
      return json(receipt);
    }
    if(path==='/api/sessions/chat'){
      if (body.recover) {
        const requestId = body.recover.request_id;
        assert.deepEqual(body, { session_id: "source", recover: { request_id: requestId } });
        assert.ok(accepted.has(requestId), "recovery queries an accepted request");
        return json({ status: "delivered", request_id: requestId, recovered: true });
      }
      const duplicate=accepted.has(body.request_id);accepted.add(body.request_id);
      if(sendFails)return json({error:'FIXTURE SEND FAILED',code:'ENGINE_UNAVAILABLE',retryable:true},503);
      return json({status:duplicate?'already_delivered':'delivered'});
    }
    if(path==='/api/files/browser-roots')return json({deviceId:body.deviceId,os:'posix',home:'/fixture',user_home:'/fixture',locations:[],roots:[{name:'fixture',path:'/fixture'}]});
    if(path==='/api/files/list')return json({deviceId:body.deviceId,path:body.path,entries:(body.path==='/fixture'
      ?[{name:'archive',type:'directory'},{name:'picked.txt',type:'file'}]
      :body.path==='/fixture/archive'?[{name:'inside.txt',type:'file'}]:[]).map(entry=>({...entry,size:entry.type==='directory'?null:16,modified_at:0}))});
    if(path==='/api/models/model-policy')return json([]);
    if(path==='/api/models'||path==='/api/models/available')return json({items:[model,{...model,id:'other-model',model:'other-fixture'}]});
    if(path==='/api/devices')return json({items:[{device_id:'local',name:'本机',type:'local',enabled:true,config:{root_path:'/fixture'}}],default_device_id:'local'});
    if(path==='/api/devices/status')return json(createDeviceStatusFixture([{device_id:'local',type:'local',root_path:'/fixture',capabilities:{}}]));
    if(path==='/api/sessions/status')return json({items:serverSessions.map(idleSessionStatus),server_time:new Date().toISOString()});
    if(path==='/api/settings')return json({});
    if(path==='/api/permission/presets')return json({presets:[]});
    return json({items:[],rules:[],success:true});
  });
  const bottom=page.locator('.input-area .cm-content[contenteditable=true]');
  const inline=page.locator('.user-msg-edit-composer');
  const recovery=page.getByRole('region',{name:'编辑重发草稿',exact:true});
  async function assertBelowInputCard(action) {
    const card = inline.locator('.chat-input-shell');
    await action.waitFor();
    const [cardBox, actionBox] = await Promise.all([card.boundingBox(), action.boundingBox()]);
    assert.ok(cardBox && actionBox && actionBox.y >= cardBox.y + cardBox.height
      && actionBox.x >= cardBox.x && actionBox.x + actionBox.width <= cardBox.x + cardBox.width,
    `inline edit action belongs below the input card: ${JSON.stringify({cardBox, actionBox})}`);
    assert.equal(await card.locator('.chat-status-bar').count(), 0, 'no top status row inside the edit card');
  }
  async function ready(id='source') {
    await page.goto(`${origin}/#/chat/${id}`);
    await page.getByText('正在载入会话…',{exact:true}).waitFor({state:'hidden'});
    await bottom.waitFor();
  }
  async function openInline(text) {
    await page.getByText('OLD USER MESSAGE',{exact:true}).waitFor();
    await page.getByRole('group',{name:'用户消息',exact:true}).hover();
    await page.getByRole('button',{name:'编辑并重发',exact:true}).click();
    await inline.locator('.cm-content[contenteditable=true]').fill(text);
  }
  async function openInlinePicker() {
    await inline.getByRole('button',{name:'选择文件',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'选择文件',exact:true});
    await dialog.getByRole('button',{name:'picked.txt',exact:true}).waitFor();
    await page.evaluate(()=>{
      const chat=document.querySelector('.chat-view-root').__vueParentComponent.setupState;
      const request=chat.filePickerRequest;
      window.__lateAttachmentResult=()=>chat.onFileSelected(request,'/fixture/private-old.txt',false);
    });
    return dialog;
  }
  async function startEdit(text, attach=false) {
    await openInline(text);
    if(attach){
      const dialog=await openInlinePicker();
      await dialog.getByRole('button',{name:'picked.txt',exact:true}).click();
      await dialog.getByRole('button',{name:'选择此文件',exact:true}).click();
      await dialog.waitFor({state:'hidden'});
      assert.equal(await bottom.innerText(),'UNRELATED-COMPOSER-DRAFT','inline attachment must preserve unrelated bottom draft exactly');
      assert.ok((await inline.innerText()).includes('picked.txt'));
      const paste=await inline.locator('.cm-content[contenteditable=true]').evaluate(element=>{
        const data=new DataTransfer();
        data.items.add(new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII='),char=>char.charCodeAt(0))],'inline-paste.png',{type:'image/png'}));
        const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data});element.dispatchEvent(event);
        return event.defaultPrevented;
      });
      assert.equal(paste,true);
      await inline.getByRole('img',{name:'inline-paste.png',exact:true}).waitFor();
      assert.equal(await page.locator('.input-area').getByRole('img',{name:'inline-paste.png',exact:true}).count(),0);
    }
    await inline.getByRole('button',{name:'发送 (Enter)',exact:true}).click();
  }
  const editText='EDITED PRIVATE DRAFT MUST SURVIVE\nsecond paragraph [fixture.txt](file://local/fixture/fixture.txt)';
  const edited=editText+'[picked.txt](file://local/fixture/picked.txt)';
  try {
    await ready();
    await bottom.fill('ATTACHMENT-DRAFT');
    const editorDocument=()=>bottom.evaluate(async element=>{
      const{EditorView}=await import('/node_modules/.vite/deps/@codemirror_view.js');
      return EditorView.findFromDOM(element).state.doc.toString();
    });
    const openAttachmentPicker=async()=>{
      await page.locator('.input-area').getByRole('button',{name:'选择文件',exact:true}).click();
      const dialog=page.getByRole('dialog',{name:'选择文件',exact:true});
      // Reopening restores the last directory asynchronously. Wait until that directory
      // is selected before typing a new path, rather than racing bootstrap's path update.
      const directory=dialog.getByRole('button',{name:'使用当前文件夹',exact:true});
      await directory.click({trial:true});
      return dialog;
    };
    let folderPicker=await openAttachmentPicker();
    await folderPicker.getByRole('button',{name:'archive',exact:true}).click();
    await folderPicker.getByRole('button',{name:'inside.txt',exact:true}).waitFor();
    assert.equal(await editorDocument(),'ATTACHMENT-DRAFT','browsing a folder must not add an attachment');
    assert.equal(await folderPicker.getByRole('button',{name:'使用当前文件夹',exact:true}).isEnabled(),true);
    await folderPicker.getByRole('button',{name:'取消',exact:true}).click();
    await folderPicker.waitFor({state:'hidden'});
    assert.equal(await editorDocument(),'ATTACHMENT-DRAFT','cancelling folder selection preserves the draft');
    folderPicker=await openAttachmentPicker();
    await folderPicker.getByPlaceholder('目录路径').fill('/fixture');
    await folderPicker.getByPlaceholder('目录路径').press('Enter');
    await folderPicker.getByRole('button',{name:'archive',exact:true}).dblclick();
    await folderPicker.getByRole('button',{name:'inside.txt',exact:true}).waitFor();
    assert.equal(await folderPicker.getByPlaceholder('目录路径').inputValue(),'/fixture/archive');
    assert.equal(await editorDocument(),'ATTACHMENT-DRAFT','a folder double click must not confirm its replacement file');
    await folderPicker.getByRole('button',{name:'使用当前文件夹',exact:true}).click();
    await folderPicker.waitFor({state:'hidden'});
    assert.equal(await editorDocument(),'ATTACHMENT-DRAFT[archive](file://local/fixture/archive/)','folder confirmation inserts the opened path with directory semantics');
    folderPicker=await openAttachmentPicker();
    await folderPicker.getByPlaceholder('目录路径').fill('/fixture');
    await folderPicker.getByPlaceholder('目录路径').press('Enter');
    await folderPicker.getByRole('button',{name:'picked.txt',exact:true}).dblclick().catch(async error => {
      console.error('File picker navigation failure:', {
        dialog: await folderPicker.innerText(), path: await folderPicker.getByPlaceholder('目录路径').inputValue(),
        files: calls.filter(call => call.path.startsWith('/api/files/')), errors,
      });
      throw error;
    });
    await folderPicker.waitFor({state:'hidden'});
    assert.equal(await editorDocument(),'ATTACHMENT-DRAFT[archive](file://local/fixture/archive/)[picked.txt](file://local/fixture/picked.txt)','a normal file double click still confirms the file');
    assert.equal(calls.filter(call=>call.path==='/api/sessions/chat').length,0,'choosing attachments does not send a message');
    await bottom.fill('UNRELATED-COMPOSER-DRAFT');
    await openInline('CANCELLED-EDIT-DRAFT');
    const cancelEdit = inline.getByRole('button',{name:'取消编辑',exact:true});
    await assertBelowInputCard(cancelEdit);
    let picker=await openInlinePicker();
    await picker.getByRole('button',{name:'取消',exact:true}).click();
    await picker.waitFor({state:'hidden'});
    await inline.getByRole('button',{name:'取消编辑',exact:true}).click();
    await page.evaluate(()=>window.__lateAttachmentResult());
    assert.equal(await bottom.innerText(),'UNRELATED-COMPOSER-DRAFT');
    await openInline('NEW-EDIT-AFTER-CANCEL');
    assert.equal(await inline.locator('.cm-content[contenteditable=true]').innerText(),'NEW-EDIT-AFTER-CANCEL');
    await inline.getByRole('button',{name:'取消编辑',exact:true}).click();
    await openInline('A-EDITOR-WITH-PENDING-PICKER');
    picker=await openInlinePicker();
    await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').selectSession('B'));
    await page.waitForURL('**/#/chat/B');
    await page.getByText('正在载入会话…',{exact:true}).waitFor({state:'hidden'});
    await picker.waitFor({state:'hidden'});
    await bottom.fill('B-UNRELATED-DRAFT');
    await page.evaluate(()=>window.__lateAttachmentResult());
    assert.equal(await bottom.innerText(),'B-UNRELATED-DRAFT');
    // The normal composer retains its own file-selection route.
    await page.locator('.input-area').getByRole('button',{name:'选择文件',exact:true}).click();
    picker=page.getByRole('dialog',{name:'选择文件',exact:true});
    await picker.getByRole('button',{name:'picked.txt',exact:true}).click();
    await picker.getByRole('button',{name:'选择此文件',exact:true}).click();
    await picker.waitFor({state:'hidden'});
    const attached=await bottom.evaluate(async element=>{
      const{EditorView}=await import('/node_modules/.vite/deps/@codemirror_view.js');
      const view=EditorView.findFromDOM(element);
      const label=element.querySelector('.cm-chip--file .cm-chip-label');
      const draft=element.querySelector('.cm-line')?.firstChild;
      const range=document.createRange();
      if(draft)range.selectNodeContents(draft);
      const textRect=range.getBoundingClientRect(),labelRect=label?.getBoundingClientRect();
      return{doc:view?.state.doc.toString(),label:label?.textContent,textTop:textRect.top,textBottom:textRect.bottom,
        labelTop:labelRect?.top,labelBottom:labelRect?.bottom};
    });
    assert.equal(attached.doc,'B-UNRELATED-DRAFT[picked.txt](file://local/fixture/picked.txt)','file selection preserves exact draft and file reference in the editor document');
    assert.equal(attached.label,'picked.txt','the selected reference renders as a file widget');
    assert.ok(Math.abs(attached.textTop-attached.labelTop)<2&&Math.abs(attached.textBottom-attached.labelBottom)<2,'draft text and file widget stay on the same visual line');
    await ready();
    assert.equal(await bottom.innerText(),'UNRELATED-COMPOSER-DRAFT');
    await page.evaluate(()=>{
      const add=IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add=function(value,...args){
        if(value instanceof Blob){IDBObjectStore.prototype.add=add;throw new DOMException('fixture private image storage full','QuotaExceededError');}
        return add.call(this,value,...args);
      };
    });
    await startEdit(editText,true);
    await recovery.getByText('fixture private image storage full',{exact:true}).waitFor();
    assert.equal(calls.filter(call=>call.path==='/api/sessions/rollback').length,0,'private image must be durably stored before rollback');
    await inline.getByRole('img',{name:'inline-paste.png',exact:true}).waitFor();
    await recovery.getByRole('button',{name:'重试编辑重发',exact:true}).click();
    await page.getByText('FIXTURE SEND FAILED',{exact:true}).first().waitFor();
    await inline.waitFor({state:'hidden'});
    await recovery.waitFor();
    assert.ok((await recovery.innerText()).includes(edited));
    // Wait for the real recurring status request, then verify the authoritative catalog retained source.
    await page.waitForResponse(response=>new URL(response.url()).pathname==='/api/sessions/status');
    await page.waitForFunction(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app').currentSession?.id==='source');
    await page.getByText('source',{exact:true}).first().waitFor();
    assert.ok((await bottom.innerText()).includes('UNRELATED-COMPOSER-DRAFT'));
    const firstPost=calls.find(call=>call.path==='/api/sessions/chat').body;
    assert.equal(firstPost.content,edited);
    assert.deepEqual(firstPost.metadata,metadata);
    assert.equal(firstPost.images.length,1);
    assert.equal(firstPost.images[0].name,'inline-paste.png');
    assert.equal(firstPost.images[0].media_type,'image/png');
    assert.equal(firstPost.images[0].data.replace(/^data:[^,]*,/,''),'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=');
    const privateRecord=await page.evaluate(()=>localStorage.getItem('anywhere.draft.edit-resends'));
    assert.ok(privateRecord.includes('draftRef'),'ordinary edit record stores only a private image reference');
    assert.ok(!privateRecord.includes('base64')&&!privateRecord.includes(firstPost.images[0].data),'ordinary edit record must not contain image bytes');
    await page.reload();
    await page.getByText('正在载入会话…',{exact:true}).waitFor({state:'hidden'});
    await recovery.waitFor();
    assert.ok((await recovery.innerText()).includes(edited),'hard reload restores complete edit draft');
    await recovery.getByRole('img',{name:'inline-paste.png',exact:true}).waitFor();
    await bottom.fill('NEWER-COMPOSER-DRAFT');
    await page.evaluate(()=>{document.querySelector('.chat-view-root').__vueParentComponent.setupState.onModelSwitch('other-model');});
    const recoveryReply = page.waitForResponse(response => response.url().endsWith("/api/sessions/chat")
      && response.request().postDataJSON()?.recover?.request_id === firstPost.request_id);
    await recovery.getByRole('button',{name:'重试编辑重发',exact:true}).click();
    assert.equal((await recoveryReply).status(), 200);
    await page.waitForFunction(()=>!localStorage.getItem('anywhere.draft.edit-resends'));
    await recovery.waitFor({state:'hidden'});
    assert.deepEqual(calls.filter(call=>call.path==='/api/sessions/chat').map(call=>call.body), [
      firstPost, { session_id: "source", recover: { request_id: firstPost.request_id } },
    ]);
    assert.equal(calls.filter(call=>call.path==='/api/sessions/rollback').length,1);
    assert.equal(accepted.size,1,'accepted response lost retry has one message identity');
    assert.ok((await bottom.innerText()).includes('NEWER-COMPOSER-DRAFT'));

    historyId='rollback-failure-input';historyVisible=true;rollbackFails=true;
    await page.reload();
    const rollbackDraft='ROLLBACK-FAILURE-DRAFT [keep](file://fixture/fixture/keep.txt)';
    await startEdit(rollbackDraft);
    await recovery.getByText('FIXTURE ROLLBACK FAILED',{exact:true}).waitFor();
    assert.ok((await inline.innerText()).includes('ROLLBACK-FAILURE-DRAFT'));
    assert.equal(await inline.locator('.cm-content').getAttribute('contenteditable'),'true','rollback failure restores inline editing');
    await inline.getByRole('button',{name:'取消编辑',exact:true}).waitFor();
    assert.equal(calls.filter(call=>call.path==='/api/sessions/chat').length,2,'failed rollback must not send');
    const rollbackAttempt=calls.filter(call=>call.path==='/api/sessions/rollback').at(-1).body;
    rollbackFails=false;sendFails=true;gateRollback=true;
    const rollbackStarted=page.waitForRequest(request=>request.url().endsWith('/api/sessions/rollback'));
    await recovery.getByRole('button',{name:'重试编辑重发',exact:true}).click();
    await rollbackStarted;
    await inline.locator('.cm-content[contenteditable=false]').waitFor();
    assert.equal(await inline.locator('.cm-content').getAttribute('contenteditable'),'false','the mounted editor shares the operation busy ref during rollback');
    assert.equal(await inline.getByRole('button',{name:'取消编辑',exact:true}).count(),0,'an in-flight edit cannot be cancelled');
    await assertBelowInputCard(inline.getByRole('status').filter({hasText:'正在重新发送…'}));
    const progress=page.locator('.input-area').getByRole('status').filter({hasText:'正在重新发送…'});
    await progress.waitFor();
    assert.equal(await recovery.count(),0,'pending resend hides the recovery card and its actions');
    assert.equal(await page.locator('.input-area').getByText('ROLLBACK-FAILURE-DRAFT',{exact:false}).count(),0,'pending resend does not repeat the edited draft below the timeline');
    assert.equal(await page.getByRole('button',{name:'重试编辑重发',exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:'关闭编辑草稿',exact:true}).count(),0);
    assert.ok((await inline.innerText()).includes('ROLLBACK-FAILURE-DRAFT'),'captured draft stays unchanged while disabled');
    await inline.locator('.cm-content').press('Backspace');
    assert.ok((await inline.innerText()).includes('keep'),'disabled inline token remains visible after a deletion key');
    const busyImageReads=await inline.locator('.cm-content').evaluate(element=>{
      const read=FileReader.prototype.readAsDataURL;let reads=0;
      FileReader.prototype.readAsDataURL=function(file){reads++;return read.call(this,file);};
      const data=new DataTransfer();data.items.add(new File([Uint8Array.of(137,80,78,71)],'late-busy.png',{type:'image/png'}));
      try{element.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));return reads;}
      finally{FileReader.prototype.readAsDataURL=read;}
    });
    assert.equal(busyImageReads,0,'disabled edit never starts reading pasted image bytes');
    assert.equal(await inline.getByRole('img',{name:'late-busy.png',exact:true}).count(),0,'disabled editor does not accept pasted images');
    await page.evaluate(()=>{const store=document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app');store.selectSession('B');});
    await page.waitForURL('**/#/chat/B');
    await page.getByText('正在载入会话…',{exact:true}).waitFor({state:'hidden'});
    await bottom.fill('B-DRAFT-WHILE-OLD-EDIT-PENDING');
    await page.getByRole('button',{name:'新建任务',exact:true}).click();
    await page.waitForURL('**/#/');
    const home=page.locator('.home-view .cm-content[contenteditable=true]');
    await home.fill('HOME-NEW-DRAFT-WHILE-OLD-EDIT-PENDING');
    const oldSent=page.waitForResponse(response=>response.url().endsWith('/api/sessions/chat')&&response.request().postDataJSON().content===rollbackDraft);
    releaseRollback();await oldSent;gateRollback=false;
    assert.equal(await recovery.count(),0,'A recovery card must not appear after source ChatView unmount');
    assert.ok((await home.innerText()).includes('HOME-NEW-DRAFT-WHILE-OLD-EDIT-PENDING'));
    assert.deepEqual(calls.filter(call=>call.path==='/api/sessions/rollback').at(-1).body,rollbackAttempt);
    assert.equal(rewinds.size,2,'one applied rewind per explicit edit operation');
    await ready('B');
    assert.ok((await bottom.innerText()).includes('B-DRAFT-WHILE-OLD-EDIT-PENDING'));
    await ready();
    await recovery.waitFor();
    assert.ok((await recovery.innerText()).includes('ROLLBACK-FAILURE-DRAFT'),'remount restores separate pending edit');
    const before=calls.filter(call=>call.path==='/api/sessions/rollback').length;
    sendFails=false;
    await recovery.getByRole('button',{name:'重试编辑重发',exact:true}).click();
    await page.waitForFunction(()=>!localStorage.getItem('anywhere.draft.edit-resends'));
    await recovery.waitFor({state:'hidden'});
    assert.equal(calls.filter(call=>call.path==='/api/sessions/rollback').length,before);
    historyId='lost-rollback-input';historyVisible=true;loseRollbackReply=true;
    await page.reload();
    const rollbackBeforeLost=calls.filter(call=>call.path==='/api/sessions/rollback').length;
    const chatBeforeLost=calls.filter(call=>call.path==='/api/sessions/chat').length;
    await startEdit('ROLLBACK-REPLY-LOST-DRAFT');
    await recovery.getByText('FIXTURE ROLLBACK RESPONSE LOST',{exact:true}).waitFor();
    assert.equal(calls.filter(call=>call.path==='/api/sessions/chat').length,chatBeforeLost);
    await page.reload();
    await recovery.waitFor();
    assert.ok((await recovery.innerText()).includes('ROLLBACK-REPLY-LOST-DRAFT'));
    await recovery.getByRole('button',{name:'重试编辑重发',exact:true}).click();
    await page.waitForFunction(()=>!localStorage.getItem('anywhere.draft.edit-resends'));
    await recovery.waitFor({state:'hidden'});
    const retriedRollback=calls.filter(call=>call.path==='/api/sessions/rollback').slice(rollbackBeforeLost);
    assert.equal(retriedRollback.length,2);assert.deepEqual(retriedRollback[0].body,retriedRollback[1].body);
    assert.deepEqual(rewindReplays, [{ status: "rewound", session_id: "source", request_id: retriedRollback[0].body.request_id }]);
    assert.equal(calls.filter(call=>call.path==='/api/sessions/chat').length,chatBeforeLost+1);
    // Consumed compaction messages restore the command token before resending, not merely their instruction.
    for(const[caseId,content,instruction,editedSource]of[
      ['compact-instruction','保留接口约束与错误详情','保留接口约束与错误详情'],
      ['compact-default','',''],
      ['compact-preserved','Compact the context','Compact the context'],
      ['compact-repositioned','压缩ba 与后文','压缩ba  与后文','压缩ba @cmd[compact] 与后文'],
    ]){
      historyId=caseId;historyContent=content;historyCompaction=true;historyVisible=true;sendFails=false;
      await page.reload();
      await page.getByRole('note',{name:'压缩上下文',exact:true}).waitFor();
      const user=page.getByRole('group',{name:'用户消息',exact:true});
      await user.hover();await user.getByRole('button',{name:'编辑并重发',exact:true}).click();
      await inline.getByText('压缩上下文',{exact:true}).waitFor();
      const restored=await inline.locator('.cm-content').innerText();
      if(content)assert.ok(restored.includes(content),'extra instruction survives entry into edit mode');
      if(editedSource)await inline.locator('.cm-content[contenteditable=true]').fill(editedSource);
      const resent=page.waitForRequest(request=>new URL(request.url()).pathname==='/api/sessions/chat');
      await inline.getByRole('button',{name:'发送 (Enter)',exact:true}).click();
      const payload=(await resent).postDataJSON();
      assert.deepEqual(payload.command,{name:'compact',instruction},'unedited resend retains explicit compaction semantics');
      assert.equal(payload.content,instruction);
      assert.deepEqual(payload.metadata,metadata);
      await page.waitForFunction(()=>!localStorage.getItem('anywhere.draft.edit-resends'));
      await recovery.waitFor({state:'hidden'});
    }
    historyContent='OLD USER MESSAGE';historyCompaction=false;
    historyId='account-picker-input';historyVisible=true;
    await page.reload();
    await openInline('ACCOUNT-A-PENDING-ATTACHMENT');
    picker=await openInlinePicker();
    await page.evaluate(async()=>{
      const scope=await import('/src/utils/userScope.ts');scope.clearUserScope();scope.adoptUserScope('another-picker-account');
      window.__lateAttachmentResult();
    });
    await picker.waitFor({state:'hidden'});
    assert.ok(!(await page.locator('body').innerText()).includes('private-old.txt'));
    historyId='logout-input';historyVisible=true;gateRollback=true;sendFails=true;
    await page.reload();
    const logoutRollback=page.waitForRequest(request=>request.url().endsWith('/api/sessions/rollback'));
    await startEdit('LOGOUT-PRIVATE-EDIT-DRAFT');
    await logoutRollback;
    const logoutPosts=calls.filter(call=>call.path==='/api/sessions/chat').length;
    await page.evaluate(async()=>{
      const scope=await import('/src/utils/userScope.ts');
      scope.clearUserScope();
      scope.adoptUserScope('fixture-different-user');
    });
    const oldRollbackDone=page.waitForResponse(response=>response.url().endsWith('/api/sessions/rollback'));
    releaseRollback();await oldRollbackDone;gateRollback=false;
    await page.waitForFunction(()=>!localStorage.getItem('anywhere.draft.edit-resends'));
    assert.equal(calls.filter(call=>call.path==='/api/sessions/chat').length,logoutPosts,'old rollback completion cannot post under a new account');
    assert.equal(await recovery.count(),0);
    // The shared input also supports an ordinary composer's disabled -> editable cycle.
    await page.evaluate(async()=>{
      const {createApp,h,ref}=await import('/node_modules/.vite/deps/vue.js');
      const {i18n}=await import('/src/i18n/index.ts');
      const {default:Input}=await import('/src/components/chat/ChatInput.vue');
      const fixture=window.__disabledInput={disabled:ref(false),text:ref('NORMAL-COMPOSER'),input:ref(null),pastes:0,
        images:ref([{id:'normal-image',name:'normal.png',src:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII='}])};
      const host=document.createElement('section');host.setAttribute('aria-label','普通输入禁用验证');document.body.append(host);
      const app=createApp({setup:()=>()=>h(Input,{ref:fixture.input,modelText:fixture.text.value,disabled:fixture.disabled.value,images:fixture.images.value,
        'onUpdate:modelText':value=>{fixture.text.value=value;},onPasteImages:()=>{fixture.pastes++;},onRemoveImage:()=>{fixture.images.value=[];}})});
      Object.assign(app._context.components,document.querySelector('#app').__vue_app__._context.components);
      app.use(i18n).mount(host);fixture.app=app;
    });
    const ordinary=page.getByRole('region',{name:'普通输入禁用验证',exact:true});
    await ordinary.locator('.cm-content[contenteditable=true]').fill('NORMAL-EDITED');
    await ordinary.getByRole('button',{name:'删除图片 normal.png',exact:true}).waitFor();
    const tokenDraft='@cmd[compact] BEFORE [keep](file://fixture/fixture/keep.txt) AFTER';
    await page.evaluate(text=>{window.__disabledInput.text.value=text;},tokenDraft);
    await ordinary.locator('.cm-content').press('ControlOrMeta+Home');
    await ordinary.locator('.cm-content').press('Delete');
    await page.waitForFunction(()=>!window.__disabledInput.text.value.includes('@cmd[compact]'));
    await ordinary.locator('.cm-content').press('ControlOrMeta+End');
    for(let i=0;i<' AFTER'.length;i++)await ordinary.locator('.cm-content').press('ArrowLeft');
    await ordinary.locator('.cm-content').press('Backspace');
    await page.waitForFunction(()=>!window.__disabledInput.text.value.includes('file://fixture/fixture/keep.txt'));
    await page.evaluate(text=>{window.__disabledInput.text.value=text;},tokenDraft);
    await page.evaluate(()=>{window.__disabledInput.disabled.value=true;});
    await ordinary.locator('.cm-content[contenteditable=false]').waitFor();
    await ordinary.locator('.cm-content').press('ControlOrMeta+Home');
    await ordinary.locator('.cm-content').press('Delete');
    await ordinary.locator('.cm-content').press('ControlOrMeta+End');
    await ordinary.locator('.cm-content').press('Backspace');
    assert.equal(await page.evaluate(()=>window.__disabledInput.text.value),tokenDraft,'disabled deletion keys cannot change the draft');
    await page.evaluate(()=>{
      const input=window.__disabledInput.input.value;
      input.insertFile('fixture','/blocked.txt',false);input.insertElement('button#blocked');input.insertContent('fixture','blocked.txt','/blocked.txt','blocked');
    });
    assert.equal(await page.evaluate(()=>window.__disabledInput.text.value),tokenDraft,'late user insertion callbacks cannot change a disabled draft');
    assert.equal(await ordinary.getByRole('button',{name:'删除图片 normal.png',exact:true}).count(),0);
    await ordinary.locator('.cm-content').evaluate(element=>{
      const data=new DataTransfer();data.items.add(new File([Uint8Array.of(137,80,78,71)],'blocked.png',{type:'image/png'}));
      element.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
      const drop=new DataTransfer();drop.setData('application/x-anywhere-file',JSON.stringify({deviceId:'fixture',path:'/blocked.txt',name:'blocked.txt',type:'file'}));
      element.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:drop}));
    });
    assert.equal(await page.evaluate(()=>window.__disabledInput.pastes),0);
    assert.equal(await page.evaluate(()=>window.__disabledInput.text.value),tokenDraft);
    await page.evaluate(()=>window.__disabledInput.input.value.clear());
    await page.waitForFunction(()=>window.__disabledInput.text.value==='');
    const syncedDraft='@cmd[compact] SYNCED-WHILE-DISABLED [keep](file://fixture/fixture/keep.txt)';
    await page.evaluate(text=>{window.__disabledInput.text.value=text;},syncedDraft);
    await ordinary.getByText('SYNCED-WHILE-DISABLED',{exact:false}).waitFor();
    assert.equal(await page.evaluate(()=>window.__disabledInput.text.value),syncedDraft,'external model synchronization remains valid while disabled');
    await page.evaluate(()=>{window.__disabledInput.disabled.value=false;});
    await ordinary.locator('.cm-content[contenteditable=true]').waitFor();
    await ordinary.locator('.cm-content').press('ControlOrMeta+Home');
    await ordinary.locator('.cm-content').press('Delete');
    await page.waitForFunction(()=>!window.__disabledInput.text.value.includes('@cmd[compact]'));
    await ordinary.locator('.cm-content').press('ControlOrMeta+End');
    await ordinary.locator('.cm-content').press('Backspace');
    await page.waitForFunction(()=>!window.__disabledInput.text.value.includes('file://fixture/fixture/keep.txt'));
    await ordinary.locator('.cm-content[contenteditable=true]').fill('NORMAL-RESUMED');
    await ordinary.getByRole('button',{name:'删除图片 normal.png',exact:true}).click();
    assert.equal(await ordinary.getByRole('img',{name:'normal.png',exact:true}).count(),0);
    assert.equal(await ordinary.locator('.cm-content').innerText(),'NORMAL-RESUMED');
    await page.evaluate(()=>window.__disabledInput.app.unmount());
    assert.deepEqual(errors,[]);
    console.log('PASS edit resend: removed inline editor and hard reload retain full recovery draft; fixed IDs/config, one rollback, failed rollback retains history, switches/remounts preserve other drafts');
  } finally { await page.close(); }
}
