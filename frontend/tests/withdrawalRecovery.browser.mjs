import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { fulfillSessionCatalog, idleSessionStatus, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationOpening, waitForObservationSubscription } from './fixtures/sessionObservation.mjs';
import assert from 'node:assert/strict';
import {createEngineConnectionFixture} from './fixtures/engineContext.mjs';
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const origin=process.env.CHAT_TEST_URL||'http://127.0.0.1:9023';
const connection=createEngineConnectionFixture('recovery-user');
const browser=await chromium.launch({headless:true});
const model={id:'fixture-model',model:'fixture-model',provider_id:'p',provider_type:'openai',provider_enabled:1,enabled:1,api_format:'responses',thinking_options:[{value:'off',label:'不思考'}],input_types:['text','image'],capabilities:{tool_calling:true}};
const agent={rev:1,status:'idle',run_id:null,suspended:false,step:0,stage:null,tool_sources:[],config_request_id:null,model:{id:model.id,name:model.model,provider:'openai-responses',thinking_level:'off'},permission:{preset:'workspace_default',presence:'attended',attitude:'cautious'},workspace:{id:'local',cwd:'/fixture',list:[{id:'local',cwd:'/fixture',device:'local'}]},todos:[]};
const row={arrival:1,kind:'user_message',title:'',content:'取回这条消息继续编辑',request_id:'withdraw-request',attachments:[{mime_type:'image/png',path:'/fixture/image.png',device_id:'local',name:'image.png'},{path:'/fixture/notes.md',device_id:'local',name:'notes.md'}]};
const calls=[],errors=[],consoleErrors=[],unexpected=[],networkFailures=[],reloadCancellations=[];
const inFlight=new Set();
let reloadRequests=new Set();
try {
 const page=await browser.newPage({locale:'zh-CN'});page.setDefaultTimeout(12000);
 page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});
 page.on('pageerror',error=>errors.push(error.message));
 page.on('request',request=>inFlight.add(request));
 page.on('requestfinished',request=>inFlight.delete(request));
 page.on('requestfailed',request=>{
  inFlight.delete(request);
  const url=new URL(request.url()),failure=request.failure()?.errorText;
  const image=url.pathname==='/api/files/get'&&url.searchParams.get('deviceId')==='local'&&url.searchParams.get('path')==='/fixture/image.png';
  const icon=url.pathname==='/assets/icons/file-types/markdown.svg';
  const detail={url:request.url(),failure};
  if(reloadRequests.has(request)&&request.method()==='GET'&&url.origin===new URL(origin).origin&&(image||icon)&&failure==='net::ERR_ABORTED'){
   reloadCancellations.push({...detail,reason:'page.reload retires resource requests from the previous document'});
  }else networkFailures.push(detail);
 });
 const opening = observationOpening('recover', 'main', {
  agent: { ...agent, model_id: model.id, thinking_level: 'off' },
 });
 opening.snapshot.queued_inputs = [row];
 await installObservationFixture(page, [opening]);
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url());
  if(!url.pathname.startsWith('/api/'))return route.continue();
  const body=req.method()==='GET'?null:req.postDataJSON();
  const json=v=>route.fulfill({json:v});calls.push({path:url.pathname,body});
  if(url.pathname==='/api/auth/me')return json({authEnabled:false,user:{userId:'recovery-user',username:'recovery-user'}});
  if(url.pathname==='/api/engine-connections')return json({connections:[connection]});
  if(isSessionCatalogRequest(url.pathname))return fulfillSessionCatalog(route,[{id:'recover',binding_state:'bound',connection_id:connection.connection_id,product_id:connection.product_id,engine_session_id:'recover',agent_id:'main',title:'恢复草稿',project_path:'/fixture',workspaces:[{id:'local',device_id:'local',path:'/fixture'}],active_workspace_id:'local'}]);
  if(url.pathname==='/api/sessions/status'&&req.method()==='POST'){
   assert.deepEqual(body.session_ids,['recover']);
   return json({items:[idleSessionStatus({ id: 'recover', agent_id: 'main' })],server_time:new Date().toISOString()});
  }
  if(url.pathname==='/api/sessions/processes'&&req.method()==='POST'){
   assert.equal(body.session_id,'recover');
   return json({session_id:'recover',processes:[]});
  }
  if(url.pathname==='/api/projects'&&req.method()==='GET')return json({items:[],total:0});
  if(url.pathname==='/api/terminals/list'&&req.method()==='GET'){
   assert.equal(url.searchParams.get('session_id'),'recover');
   return json({terminals:[]});
  }
  if(url.pathname==='/api/files/list'&&req.method()==='POST'){
   assert.equal(body.deviceId,'local');assert.equal(body.path,'/fixture');
   return json({deviceId:'local',path:'/fixture',entries:[]});
  }
  if(url.pathname==='/api/sessions/accepted-rules')return json({rules:[]});
  if(url.pathname==='/api/sessions/mark-read')return json({success:true});
  if (url.pathname === '/api/sessions/withdraw') {
   assert.deepEqual(body, {session_id:'recover',request_id:row.request_id,expected_arrival:row.arrival});
   await page.evaluate(() => window.__observationFixture.queue('recover', []));
   await page.getByRole('group', { name: '未读用户消息', exact: true }).waitFor({ state: 'detached' });
   return json({ status: 'withdrawn' });
  }
  if(url.pathname==='/api/sessions/chat')return json({status:'delivered'});
  if(url.pathname==='/api/models'||url.pathname==='/api/models/available')return json({items:[model]});
  if(url.pathname==='/api/devices')return json({items:[{device_id:'local',name:'本机',type:'local',enabled:true,config:{root_path:'/fixture'}}],default_device_id:'local'});
  if(url.pathname==='/api/devices/status')return json(createDeviceStatusFixture([{device_id:'local',type:'local',root_path:'/fixture',capabilities:{}}]));
  if(url.pathname==='/api/git/status')return json({state:'not_repo',device_id:'local',path:'/fixture',reason:''});
  if(url.pathname==='/api/files/get')return route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=','base64')});
  if(url.pathname==='/api/files/batch-stat'||url.pathname==='/api/files/batch-list')return json({results:[]});
  if(url.pathname==='/api/permission/presets')return json({presets:[]});
  if(url.pathname==='/api/settings')return json({});
  unexpected.push(`${req.method()} ${url.pathname}`);
  return route.fulfill({status:501,json:{code:'UNEXPECTED_FIXTURE_API'}});
 });
 await page.goto(`${origin}/#/chat/recover`);
 await waitForObservationSubscription(page, 'recover', 1, 'main');
 const bottom=page.locator('.input-area'),editor=bottom.locator('.cm-content[contenteditable=true]');
 await bottom.getByRole('button',{name:'选择模型：fixture-model',exact:true}).waitFor().catch(async e=>{console.log('ERRORS',errors,'BODY',await page.locator('body').innerText());throw e;});
 const baselinePermission=await bottom.locator('.permission-trigger').innerText();
 await editor.fill('保留我正在写的草稿');
 await bottom.locator('.permission-trigger').click();
 await page.getByRole('option').nth(1).click();
 await page.mouse.click(20,20);
 const draftPermission=await bottom.locator('.permission-trigger').innerText();
 assert.notEqual(draftPermission,baselinePermission);
 const bubble=page.getByRole('group',{name:'未读用户消息',exact:true});await bubble.hover();
 await bubble.getByRole('button',{name:'撤回到输入框',exact:true}).click().catch(async e=>{console.log('BUBBLE',await bubble.innerText(),await bubble.locator('button').evaluateAll(nodes=>nodes.map(n=>({aria:n.getAttribute('aria-label'),title:n.title,html:n.outerHTML}))));throw e;});
 await page.waitForFunction(()=>document.querySelector('.input-area .cm-content')?.textContent?.includes('取回这条消息继续编辑'));
 assert.equal(await bottom.getByRole('tab').count(),2);
 assert.equal(await bottom.locator('.permission-trigger').innerText(),baselinePermission,'withdrawn tab starts with server permission, not another tab\'s unsent selection');
 assert.equal(await bottom.getByRole('img',{name:'image.png',exact:true}).count(),1);
 assert.ok((await editor.innerText()).includes('notes.md'));
 assert.equal(await editor.evaluate(element => element === document.activeElement),true,'withdrawal focuses the restored draft');
 await page.keyboard.insertText('接着写');
 await editor.filter({hasText:/接着写\s*$/}).waitFor();
 await bottom.getByRole('tab').filter({hasText:'保留我正在写的草稿'}).click();
 assert.equal(await editor.innerText(),'保留我正在写的草稿');
 assert.equal(await bottom.locator('.permission-trigger').innerText(),draftPermission,'original draft keeps its own permission choice');
 await page.mouse.click(20,20);
 await bottom.getByRole('tab').filter({hasText:'取回这条消息继续编辑'}).click();
 // Only requests already in flight belong to the document explicitly retired by this refresh.
 reloadRequests=new Set(inFlight);
 await page.reload();
 await bottom.getByRole('tab').filter({hasText:'取回这条消息继续编辑'}).waitFor();
 assert.equal(await bottom.getByRole('tab').count(),2,'all draft tabs survive refresh');
 assert.ok((await editor.innerText()).includes('取回这条消息继续编辑'));
 await editor.fill('编辑后的消息');
 await Promise.all([
  page.waitForResponse(response => response.url().endsWith('/api/sessions/chat')),
  bottom.getByRole('button', { name: '发送 (Enter)', exact: true }).click(),
 ]);
 const sent=calls.filter(c=>c.path==='/api/sessions/chat').at(-1).body;
 assert.notEqual(sent.request_id,row.request_id);assert.equal(sent.content,'编辑后的消息');assert.equal(sent.images.length,1);
 await page.waitForFunction(()=>document.querySelector('.input-area .cm-content')?.textContent==='保留我正在写的草稿');
 assert.deepEqual(unexpected,[],'all API requests must match the local fixture contract');
 assert.deepEqual(networkFailures,[],'only the explicit refresh may cancel its previous image/icon requests');
 assert.deepEqual(consoleErrors,[]);
 assert.deepEqual(errors,[]);
 for(const cancellation of reloadCancellations){
  assert.equal(cancellation.failure,'net::ERR_ABORTED');
  assert.equal(cancellation.reason,'page.reload retires resource requests from the previous document');
 }
 console.log(`PASS expected refresh cancellation: ${reloadCancellations.length} previous-document image/icon requests; reason=explicit page.reload; unexpected network failures=0`);
 console.log('PASS real ChatView withdrawal restores text/files/image into separate draft, preserves original, survives refresh and sends a new request identity');
} finally {await browser.close()}
