// Current rendering and composer APIs, with clipboard/network fixtures only.
import assert from 'node:assert/strict';import{createRequire}from'node:module';
import { popoverLifetimeChecks } from './popoverLifetimeChecks.browser.mjs';
import { composerEntryAlignmentChecks, composerPlacementChecks } from './composerEntryAlignmentChecks.browser.mjs';
import { messageTimeChecks } from './messageTimeChecks.browser.mjs';
const{chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const origin=process.env.CHAT_TEST_URL||'http://127.0.0.1:9002',calls=[];const browser=await chromium.launch({headless:true});
const text='@cmd[compact]\n请用 @skill[review] 检查 [a.py](file://remote/tmp/a.py) @element[button #submit] @content[remote:/tmp/a.py:L2:C1-L4:C3]\n';
const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZ8AAAAASUVORK5CYII=';
try{
 const page=await browser.newPage({locale: "zh-CN"});page.setDefaultTimeout(10000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route(`${origin}/b7-bubble`,r=>r.fulfill({contentType:'text/html',body:'<html><body><div id="app"></div><div id="read"></div><div id="pending"></div><div id="inrun"></div><div id="outside"></div></body></html>'}));
 await page.route('**/api/**',async route=>{const req=route.request(),url=new URL(req.url());if(!url.pathname.startsWith('/api/'))return route.continue();const body=req.method()==='GET'?null:req.postDataJSON();calls.push({path:url.pathname,body});const json=v=>route.fulfill({contentType:'application/json',body:JSON.stringify(v)});if(url.pathname==='/api/files/get')return route.fulfill({contentType:'image/png',body:Buffer.from(image,'base64')});if(url.pathname==='/api/sessions/chat')return json({status:'delivered',reply_id:'r'});return route.fulfill({status:501,body:'{}'});});
 await page.goto(`${origin}/b7-bubble`);
 await page.evaluate(async({text,image})=>{
  await import('/src/styles/common.css');await import('/src/styles/theme/light.css');await import('/src/components/chat/MessageTimeline.css');await import('/node_modules/element-plus/dist/index.css');
  const{createApp,h}=await import('/node_modules/.vite/deps/vue.js');const{installElementPlus:ElementPlus}=await import('/src/elementPlus.ts');
  const storeSource=await(await fetch('/src/stores/app.ts')).text();const{createPinia}=await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
  const{default:Input}=await import('/src/components/chat/ChatInput.vue');const{renderContentItem}=await import('/src/view/renderers.ts');const rendererSource=await(await fetch('/src/view/renderers.ts')).text();const vueRenderUrl=rendererSource.match(/from "([^\"]*\/view\/vueRender\.ts[^\"]*)"/)[1];const{setRenderPinia,setAppContext}=await import(vueRenderUrl);const{ConversationStore}=await import('/tests/fixtures/browserSkeleton.ts');const{TimelineSync}=await import('/src/composables/timelineSync.ts');const{chatViewPolicy}=await import('/src/view/timelinePolicy.ts');const{sessions}=await import('/src/api/index.ts');const{toGalleryItems,storedImagesToRequest}=await import('/src/types/userImages.ts');
  window.__copies=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>window.__copies.push(value)}});
  const stored=[{id:'image1',name:'preview.png',media_type:'image/png',data:`data:image/png;base64,${image}`}];
  const app=createApp({setup(){return()=>h(Input,{modelText:'带图片发送',images:toGalleryItems(stored),onSend:async content=>sessions.chat('fixture',{content,images:await storedImagesToRequest(stored)})})}});const pinia=createPinia();app.use(pinia);app.use(ElementPlus);setRenderPinia(pinia);setAppContext(app._context);app.use((await import("/src/i18n/index.ts")).i18n).mount('#app');
  const store=new ConversationStore('s:main'),sync=new TimelineSync(store,chatViewPolicy);
  // The read bubble is seeded from an ordinary historical timeline page.
  sync.docs({rev:1,timeline:[{entry_key:'input',kind:'input.received',run_id:null,rev:1,seq:1,idx:0,last_seq:1,step:0,payload:{request_id:'read',messages:[{role:'user',content:text,attachments:[{device_id:'remote',path:'/tmp/picture.png',mime_type:'image/png',filename:'picture.png',size:1}]}]}}]},{kind:'summary'});
  sync.setInbox([{arrival:2,kind:'user_message',content:'排队消息 @skill[review] [b.txt](file://remote/tmp/b.txt)',requestId:'pending'}]);
  // Run-panel membership: a user message carrying runKey stays inside the block
  // (liftTrigger only strips runKey from the run's trigger input).
  sync.docs({rev:2,timeline:[
   {entry_key:'run:1',kind:'run',run_id:'run-1',rev:1,seq:2,idx:0,last_seq:2,step:0,payload:{outcome:'completed',started_at:1,ended_at:2,rewind_to_seq:1,trigger_entry_key:'input',trigger:{kind:'inbox',request_id:'read'}}},
   {entry_key:'mid-input',kind:'input.received',run_id:'run-1',rev:1,seq:3,idx:0,last_seq:3,step:1,payload:{request_id:'mid',messages:[{role:'user',content:'块内插话'}]}},
   {entry_key:'answer',kind:'model.call.content',run_id:'run-1',rev:1,seq:4,idx:0,last_seq:4,step:1,payload:{content:'块内回答'}},
  ]},{kind:'summary'});
  const bubbles=store.state.nodes.filter(node=>node.kind==='userMessage');
  // #read 只装块外已读消息（块内的 mid 由 #inrun 单独验证，混装会被
  // replaceChildren 清掉前一条的 Vue 挂载点）。
  const disposes=[];for(const node of bubbles){
   if(node.unread){disposes.push(renderContentItem(node,document.getElementById('pending')));document.getElementById('pending').style='width:640px;padding:20px';}
   else if(!node.runKey){disposes.push(renderContentItem(node,document.getElementById('read')));document.getElementById('read').style='width:640px;padding:20px';}
  }
  // Edit-capable context (same shape ChatView passes down): block-external vs
  // block-internal user messages differ only in edit affordance; both retain their pin.
  const{ref}=await import('/node_modules/.vite/deps/vue.js');
  const editContext={editIntent:ref(null),onResend:()=>{}};
  for(const[id,node]of[['outside',bubbles.find(n=>!n.unread&&!n.runKey)],['inrun',bubbles.find(n=>n.runKey)]]){
   disposes.push(renderContentItem(node,document.getElementById(id),editContext));document.getElementById(id).style='width:640px;padding:20px';
  }
  window.__b7={app,disposes};
 },{text,image});
 const read=page.locator('#read'),pending=page.locator('#pending'),outside=page.locator('#outside'),inrun=page.locator('#inrun');
 // Run-panel membership affects editing only; every user message retains its scroll reserve.
 await outside.getByRole('group',{name:'用户消息',exact:true}).waitFor();
 await inrun.getByRole('group',{name:'用户消息',exact:true}).waitFor();
 for(const host of [read,pending,outside,inrun]){
  assert.equal(await host.locator('.user-msg-pin').count(),1,'every user message retains its user-msg-pin');
 }
 const reserves=await page.evaluate(async()=>{
  const{renderContentItem}=await import('/src/view/renderers.ts');
  const results=[];
  for(const extra of [{},{runKey:'run-1'},{unread:true},{runKey:'run-1',unread:true}]){
   const scroller=document.createElement('div');scroller.style='height:100px;overflow:auto;--user-msg-pin-h:300px';
   const host=document.createElement('div');scroller.append(host);document.body.append(scroller);
   const dispose=renderContentItem({kind:'userMessage',key:'empty',rev:1,text:'',...extra},host);
   const group=host.querySelector('[role="group"]');
   results.push({height:scroller.scrollHeight,content:group?.textContent,unread:extra.unread===true});
   dispose?.();
   scroller.remove();
  }
  return results;
 });
 for(const reserve of reserves){
  assert.ok(reserve.height>=300,'empty user messages retain scroll clearance regardless of run membership or unread state');
  assert.ok(reserve.content?.includes('（空消息）'),'empty message placeholder remains visible');
  assert.equal(reserve.content.includes('消息未读'),reserve.unread,'empty messages also show the projected unread status');
 }
 await outside.hover();assert.equal(await outside.getByRole('button',{name:'编辑并重发',exact:true}).count(),1,'block-external user message keeps the edit button');
 await inrun.hover();assert.equal(await inrun.getByRole('button',{name:'编辑并重发',exact:true}).count(),0,'run-panel user message must not offer edit-resend');
 assert.equal(await inrun.getByRole('button',{name:'复制消息全文',exact:true}).count(),1,'run-panel user message keeps copy');
 await read.getByText('压缩上下文',{exact:true}).waitFor();await read.getByText('review',{exact:true}).waitFor();await read.getByText('a.py',{exact:true}).waitFor();await read.getByRole('img',{name:'picture.png',exact:true}).waitFor();await read.getByText('a.py L2:C1-L4:C3',{exact:true}).waitFor();await read.getByText('button#submit',{exact:true}).waitFor();
 // Content hidden by the collapsed preview can still affect the bubble's width.
 const longCode = 'a'.repeat(160);
 await page.evaluate(async line => {
  const { renderContentItem } = await import('/src/view/renderers.ts');
  const host = document.createElement('section');
  host.id = 'wide-code-message';
  host.style.cssText = 'width:900px;overflow:clip;display:flow-root';
  document.body.append(host);
  const text = '这是一段应该完整显示的说明。'.repeat(24) + '\n\n___\n\n```text\n' + line + '\n```';
  const dispose = renderContentItem({kind:'userMessage',key:host.id,rev:1,text}, host);
  window.__b7.removeWideCodeMessage = () => { dispose?.(); host.remove(); };
 }, longCode);
 const wideCodeHost = page.locator('#wide-code-message');
 const wideCodeMessage = wideCodeHost.getByRole('group', {name:'用户消息', exact:true});
 const code = wideCodeMessage.locator('code');
 await code.waitFor({state:'attached'});
 const assertBubbleFits = async state => {
  const host = await wideCodeHost.boundingBox();
  const bubble = await wideCodeMessage.locator('.user-bubble').boundingBox();
  assert.ok(host && bubble && bubble.x >= host.x && bubble.x + bubble.width <= host.x + host.width,
    `${state}: user bubble must stay inside the timeline (${JSON.stringify({host,bubble})})`);
 };
 for (const width of [900, 320]) {
  await wideCodeHost.evaluate((host, width) => { host.style.width = `${width}px`; }, width);
  await assertBubbleFits(`${width}px collapsed`);
  await wideCodeMessage.getByRole('button', {name:'展开用户消息'}).click();
  await assertBubbleFits(`${width}px expanded`);
  await wideCodeMessage.getByRole('separator').waitFor();
  assert.equal((await code.textContent()).trim(), longCode, 'long code keeps its complete content');
  const scroll = await code.evaluate(el => { el.scrollLeft = el.scrollWidth; return el.scrollLeft; });
  assert.ok(scroll > 0, `${width}px: horizontal scrolling stays inside the code block`);
  await wideCodeMessage.getByRole('button', {name:'收起用户消息'}).click();
  await assertBubbleFits(`${width}px collapsed again`);
 }
 await page.evaluate(() => window.__b7.removeWideCodeMessage());
 const fileTagSpacing = await read.getByRole('link', { name: 'a.py', exact: true }).evaluate(link => {
  const style = getComputedStyle(link);
  return { start: parseFloat(style.marginInlineStart), end: parseFloat(style.marginInlineEnd) };
 });
 assert.ok(fileTagSpacing.start > 0 && fileTagSpacing.end > 0, 'user Markdown file tags leave space on both sides');
 assert.equal(await read.getByText('压缩上下文',{exact:true}).count(),1,'command appears once');
 assert.equal((await read.innerText()).includes('@cmd[compact]'),false,'command source is removed from the Markdown body');
 // Trusted compaction declarations follow inbox → consumed history through the production renderer.
 await page.evaluate(async()=>{
  const{renderContentItem}=await import('/src/view/renderers.ts');
  const{projectInboxItem,pendingUserNodes}=await import('/tests/fixtures/chatProjection.ts');
  const{projectEntries}=await import('/tests/fixtures/chatProjection.ts');
  const{chatViewPolicy}=await import('/src/view/timelinePolicy.ts');
  const hostFor=id=>{const host=document.createElement('div');host.id=id;host.style='width:640px;padding:20px';document.body.append(host);return host;};
  const history=(requestId,content,compaction_intent)=>projectEntries([{
   entry_key:`input:${requestId}`,kind:'input.received',run_id:null,rev:2,seq:10,idx:0,last_seq:10,step:0,
   payload:{kind:'user_message',request_id:requestId,compaction_intent,into_model_input:false,messages:[{role:'user',content}]},
  }],chatViewPolicy)[0];
  const inbox=[{arrival:1,kind:'user_message',title:'',request_id:'compact-instruction',content:'保留 **接口约束**',compaction_intent:true}].map(projectInboxItem);
  const pending=pendingUserNodes(inbox,[])[0];
  const pendingHost=hostFor('compact-pending');
  const disposePending=renderContentItem(pending,pendingHost);
  const {ConversationStore}=await import('/tests/fixtures/browserSkeleton.ts');
  const {TimelineSync}=await import('/src/composables/timelineSync.ts');
  const store=new ConversationStore('compact-empty:main');
  const sync=new TimelineSync(store,chatViewPolicy);
  const emptyInbox=[{
   arrival:1,kind:'user_message',title:'',request_id:'compact-default',content:'',compaction_intent:true,
  }].map(projectInboxItem);
  sync.setInbox(emptyInbox);
  const emptyHost=hostFor('compact-default');
  const pendingEmpty=store.state.nodes.filter(node=>node.kind==='userMessage');
  if(pendingEmpty.length!==1)throw new Error('Expected a single unread compaction bubble');
  const disposeEmpty=renderContentItem(pendingEmpty[0],emptyHost);
  renderContentItem(history('compact-preserved','Compact the context',true),hostFor('compact-preserved'));
  renderContentItem(history('ordinary-text','压缩上下文',false),hostFor('compact-ordinary'));
  renderContentItem(history('ordinary-default','Compact the context',false),hostFor('compact-ordinary-default'));
  window.__compaction={consume:()=>{
   disposePending?.();
   renderContentItem(history('compact-instruction','保留 **接口约束**',true),pendingHost);
   sync.docs({rev:2,timeline:[{
    entry_key:'card:10',kind:'input.received',run_id:null,rev:2,seq:10,idx:0,last_seq:10,step:0,
    payload:{kind:'user_message',request_id:'compact-default',inbox_arrival:1,compaction_intent:true,into_model_input:false,messages:[{role:'user',content:''}]},
   },{
    entry_key:'card:11',kind:'context.compaction',run_id:null,rev:2,seq:11,idx:0,last_seq:11,step:0,
    payload:{trigger:'proactive',outcome:'completed'},
   }]},{kind:'incremental'});
   const committed=store.state.nodes.filter(node=>node.kind==='userMessage');
   if(committed.length!==1 || !committed[0].replaces.includes(pendingEmpty[0].key) || committed[0].unread){
    throw new Error('Expected the committed compaction card to take over the unread bubble via its arrival identity');
   }
   disposeEmpty?.();
   renderContentItem(committed[0],emptyHost);
  }};
 });
 const compactPending=page.locator('#compact-pending'),compactDefault=page.locator('#compact-default');
 for(const host of [compactPending,compactDefault]){
  await host.getByRole('note',{name:'压缩上下文',exact:true}).waitFor();
  assert.equal(await host.getByText('压缩上下文',{exact:true}).count(),1,'trusted operation label appears once');
 }
 const preserved=page.locator('#compact-preserved');
 assert.equal(await preserved.getByRole('note',{name:'压缩上下文',exact:true}).count(),1);
 assert.equal(await preserved.getByText('Compact the context',{exact:true}).count(),1,'legacy body remains visible');
 await compactPending.locator('strong').getByText('接口约束',{exact:true}).waitFor();
 assert.equal(await page.locator('#compact-ordinary').getByRole('note').count(),0,'ordinary body text never claims compaction intent');
 assert.equal(await page.locator('#compact-ordinary-default').getByText('Compact the context',{exact:true}).count(),1,'ordinary fallback-looking text remains visible');
 const compactionStyle=await compactPending.getByRole('note',{name:'压缩上下文',exact:true}).evaluate(el=>{
  const style=getComputedStyle(el),bubble=el.closest('.user-bubble'),frame=getComputedStyle(bubble);
  return{font:style.fontSize,bodyFont:frame.fontSize,color:style.color,bodyColor:frame.color,border:style.borderTopWidth,background:style.backgroundColor,icon:el.querySelector('svg')!==null};
 });
 assert.equal(compactionStyle.font,compactionStyle.bodyFont,'operation uses normal message font size');
 assert.notEqual(compactionStyle.color,compactionStyle.bodyColor,'operation has its own color');
 assert.equal(compactionStyle.border,'0px');assert.equal(compactionStyle.background,'rgba(0, 0, 0, 0)');
 assert.equal(compactionStyle.icon,true);
 const operationBox=await compactPending.getByRole('note',{name:'压缩上下文',exact:true}).boundingBox();
 const instructionBox=await compactPending.locator('strong').boundingBox();
 assert.ok(operationBox && instructionBox && Math.abs(operationBox.y-instructionBox.y)<3,`compaction label and instruction stay on the same line: ${JSON.stringify({operationBox,instructionBox,html:await compactPending.locator('.user-msg-bubble-content').innerHTML()})}`);
 await compactPending.getByText('消息未读',{exact:true}).waitFor();
 await compactDefault.getByText('消息未读',{exact:true}).waitFor();
 await page.evaluate(()=>window.__compaction.consume());
 assert.equal(await compactDefault.getByText('消息未读',{exact:true}).count(),0,'consumption clears the empty request’s unread footer');
 assert.equal(await compactDefault.getByRole('note',{name:'压缩上下文',exact:true}).count(),1);
 assert.equal(await compactDefault.getByText('（空消息）',{exact:true}).count(),0);
 await compactPending.getByRole('note',{name:'压缩上下文',exact:true}).waitFor();
 assert.equal(await compactPending.getByText('消息未读',{exact:true}).count(),0,'consumption clears the visible unread status');
 assert.equal(await compactPending.getByText('压缩上下文',{exact:true}).count(),1,'consumption preserves one operation line');
 assert.equal((await compactPending.innerText()).includes('保留 接口约束'),true,'history preserves extra instruction');
 assert.equal(await compactPending.locator('[data-unread]').count(),0,'consumed history loses unread marker');
 assert.equal((await compactPending.innerText()).includes('完成'),false,'request does not invent completion state');
 // Exercise the actual user Markdown component with code, formatting, hostile token payloads,
 // adjacent references, navigation, and a full content replacement (no stale delegated handlers).
 await page.evaluate(async()=>{
  const{createApp,h,ref}=await import('/node_modules/.vite/deps/vue.js');
  const{default:Bubble}=await import('/src/components/chat/UserMessageBubble.vue');
  const{provideSessionBus}=await import('/src/composables/useSessionBus.ts');
  const host=document.createElement('div');host.id='references';host.style='width:1000px;padding:20px';document.body.append(host);
  const source=ref('**bold @skill[strong]** *italic* [web](https://example.com) `@skill[literal]`\n\n```text\n@skill[fenced]\n@content[remote:/tmp/code.py:L1]\n```\n\n@content[remote:/tmp/a.py:L2] @content[remote:/tmp/b.py:L3] @content[remote:/tmp/c.py:#"selected <img src=x onerror=window.__tokenXss=1>"] @element[button #safe "<img src=x onerror=window.__tokenXss=1>"] @skill[<img src=x onerror=window.__tokenXss=1>]');
  window.__referenceEvents=[];
  const visible=ref(true);
  const app=createApp({setup(){const bus=provideSessionBus();bus.on('open-file',value=>window.__referenceEvents.push(value));return()=>visible.value?h(Bubble,{text:source.value}):null;}});
  app.use((await import('/src/i18n/index.ts')).i18n).mount(host);
  window.__references={app,source,visible};
 });
 const references=page.locator('#references');
 // hover() may emit mouseover before its automatic scroll event is delivered.
 // Settle that scroll first so the tooltip is opened after scroll-dismiss runs.
 const hoverReference=async locator=>{
  await page.mouse.move(0,0);
  await locator.scrollIntoViewIfNeeded();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await locator.hover();
 };
 await references.getByText('strong',{exact:true}).waitFor();
 assert.equal(await references.locator('strong').textContent(),'bold strong','Markdown formatting spans reference chips');
 assert.equal(await references.locator('em').innerText(),'italic');
 assert.equal(await references.getByRole('link',{name:'web',exact:true}).getAttribute('href'),'https://example.com');
 assert.equal(await references.locator('code').filter({hasText:'@skill[literal]'}).count(),1,'inline code keeps raw token');
 assert.equal(await references.locator('[data-user-reference]').filter({hasText:'literal'}).count(),0);
 assert.equal(await references.locator('[data-user-reference]').filter({hasText:'fenced'}).count(),0,'fenced code keeps raw token');
 assert.equal(await references.locator('code').filter({hasText:'@skill[fenced]'}).count(),1);
 assert.equal(await references.locator('code').filter({hasText:'@content[remote:/tmp/code.py:L1]'}).count(),1);
 await references.getByText('a.py L2',{exact:true}).click();
 await references.getByRole('button',{name:'b.py L3',exact:true}).focus();await page.keyboard.press('Enter');
 assert.deepEqual(await page.evaluate(()=>window.__referenceEvents),[{deviceId:'remote',path:'/tmp/a.py',isDir:false},{deviceId:'remote',path:'/tmp/b.py',isDir:false}]);
 await hoverReference(references.getByText('button#safe',{exact:true}));
 await page.locator('.element-descriptor-popover').getByText('button #safe "<img src=x onerror=window.__tokenXss=1>"',{exact:true}).waitFor();
 assert.equal(await references.locator('img[src="x"], [onerror]').count(),0,'token labels and details never create HTML');
 assert.equal(await page.evaluate(()=>window.__tokenXss),undefined);
 const chipStyle=await references.getByText('strong',{exact:true}).evaluate(el=>{
  const s=getComputedStyle(el.parentElement),body=getComputedStyle(el.closest('.markdown-body'));
  return {display:s.display,bg:s.backgroundColor,border:s.borderTopWidth,font:s.fontSize,bodyFont:body.fontSize,weight:s.fontWeight};
 });
 assert.deepEqual(chipStyle,{display:'inline',bg:'rgba(0, 0, 0, 0)',border:'0px',font:chipStyle.bodyFont,bodyFont:chipStyle.bodyFont,weight:'400'},'references use normal-sized borderless colored inline text');
 const referenceSpacing=await references.getByText('strong',{exact:true}).evaluate(el=>{
  const style=getComputedStyle(el.parentElement);
  return {start:parseFloat(style.marginInlineStart),end:parseFloat(style.marginInlineEnd),font:parseFloat(style.fontSize)};
 });
 assert.equal(referenceSpacing.start,referenceSpacing.font*0.25,'Markdown tags reserve the same leading space as composer tags');
 assert.equal(referenceSpacing.end,referenceSpacing.font*0.25,'Markdown tags reserve the same trailing space as composer tags');
 const popover=page.locator('.element-descriptor-popover');
 await hoverReference(references.getByText('button#safe',{exact:true}));
 await popover.getByText('button#safe',{exact:true}).waitFor();
 await page.evaluate(()=>{window.__references.source.value='replacement **body** @skill[updated]';});
 await references.getByText('updated',{exact:true}).waitFor();
 await popover.waitFor({state:'hidden'});
 assert.equal(await references.getByText('strong',{exact:true}).count(),0,'replacement removes old references');
 // A later popover belongs to another bubble: neither replacement nor unmount may hide it.
 await hoverReference(references.getByText('updated',{exact:true}));
 await popover.getByText('技能引用',{exact:true}).waitFor();
 await hoverReference(pending.getByText('review',{exact:true}));
 await popover.getByText('技能引用',{exact:true}).waitFor();
 await page.evaluate(()=>{window.__references.source.value='@skill[replacement]';});
 await references.getByText('replacement',{exact:true}).waitFor();
 await popover.getByText('技能引用',{exact:true}).waitFor({state:'visible'});
 await page.evaluate(()=>{window.__references.visible.value=false;});
 await references.getByText('replacement',{exact:true}).waitFor({state:'detached'});
 await popover.getByText('技能引用',{exact:true}).waitFor({state:'visible'});
 await page.evaluate(()=>{window.__references.visible.value=true;});
 await hoverReference(references.getByText('replacement',{exact:true}));
 await popover.getByText('技能引用',{exact:true}).waitFor();
 await page.evaluate(()=>{window.__references.visible.value=false;});
 await references.getByText('replacement',{exact:true}).waitFor({state:'detached'});
 await popover.waitFor({state:'hidden'});
 await page.evaluate(()=>{window.__references.visible.value=true;});
 await hoverReference(references.getByText('replacement',{exact:true}));
 await popover.getByText('技能引用',{exact:true}).waitFor();
 await page.evaluate(()=>{window.__references.source.value='    @cmd[compact]\n    @skill[indented]';});
 await references.locator('code').filter({hasText:'@cmd[compact]'}).waitFor();
 await popover.waitFor({state:'hidden'});
 assert.equal(await references.getByText('压缩上下文',{exact:true}).count(),0,'indented command token remains code');
 assert.equal(await references.locator('[data-user-reference]').count(),0,'indented skill token remains code');
 await page.evaluate(()=>{window.__references.source.value='@cmd[compact]';});
 await hoverReference(references.getByText('压缩上下文',{exact:true}));
 await popover.getByText('压缩上下文',{exact:true}).waitFor();
 await page.evaluate(()=>window.__references.app.unmount());
 await popover.waitFor({state:'hidden'});
 assert.equal(await references.locator('[data-user-reference]').count(),0);
 await pending.getByRole('group',{name:'未读用户消息',exact:true}).waitFor();await pending.getByText('review',{exact:true}).waitFor();await pending.getByText('b.txt',{exact:true}).waitFor();
 await read.hover();await read.getByRole('button',{name:'复制消息全文',exact:true}).click();await read.getByRole('button',{name:'已复制',exact:true}).waitFor();
 const copied=await page.evaluate(()=>window.__copies[0]);assert.equal(copied,text+'[picture.png](file://remote/tmp/picture.png)');
 await pending.hover();await pending.getByRole('button',{name:'复制消息全文',exact:true}).click();await pending.getByRole('button',{name:'已复制',exact:true}).waitFor();assert.equal(await page.evaluate(()=>window.__copies[1]),'排队消息 @skill[review] [b.txt](file://remote/tmp/b.txt)');
 await page.getByRole('img',{name:'preview.png',exact:true}).waitFor();await page.getByRole('img',{name:'preview.png',exact:true}).evaluate(img=>img.decode());
 await Promise.all([page.waitForResponse(r=>r.url().endsWith('/sessions/chat')),page.getByRole('button',{name:'发送 (Enter)',exact:true}).click()]);
 const sent=calls.find(c=>c.path==='/api/sessions/chat');assert.equal(sent.body.content,'带图片发送');assert.deepEqual(sent.body.images,[{id:'image1',name:'preview.png',media_type:'image/png',data:`data:image/png;base64,${image}`}]);
 // All Markdown surfaces share reference rendering without passing user-only extensions.
 await page.evaluate(async()=>{
  const {createApp,h}=await import('/node_modules/.vite/deps/vue.js');
  const {default:Markdown}=await import('/src/components/chat/MarkdownRenderer.vue');
  const host=document.createElement('div');host.id='shared-markdown';host.style='width:320px;font-size:18px;padding:20px';document.body.append(host);
  const app=createApp({render:()=>h(Markdown,{plain:true,content:'@skill[shared] @cmd[compact] @element[button #shared] @content[remote:/tmp/a.ts:L1] `@skill[code]`\n\n```text\n@skill[fence]\n```'})});
  app.use((await import('/src/i18n/index.ts')).i18n).mount(host);window.__sharedMarkdown=app;
 });
 const shared=page.locator('#shared-markdown');
 await shared.getByText('shared',{exact:true}).waitFor();
 assert.equal(await shared.locator('[data-user-reference]').count(),4);
 assert.equal(await shared.locator('code').filter({hasText:'@skill[code]'}).count(),1);
 assert.equal(await shared.locator('code').filter({hasText:'@skill[fence]'}).count(),1);
 assert.equal(await shared.locator('[data-user-reference][role="button"]').count(),0,'plain thinking references remain noninteractive');
 await hoverReference(shared.getByText('shared',{exact:true}));
 assert.equal(await page.locator('.element-descriptor-popover:visible').count(),0,'plain thinking references do not open a hover popover');
 for(const theme of ['light','dark']){
  await page.evaluate(async(theme)=>{await import(`/src/styles/theme/${theme}.css`);document.documentElement.setAttribute('data-theme',theme);},theme);
  const overflow=await shared.evaluate(el=>el.scrollWidth>el.clientWidth);
  assert.equal(overflow,false,`${theme}: inline references wrap inside narrow Markdown`);
  const tagStyles=await shared.locator('.syntax-tag').evaluateAll(tags=>tags.map(el=>{const s=getComputedStyle(el);return{font:s.fontSize,parent:getComputedStyle(el.parentElement).fontSize,bg:s.backgroundColor,border:s.borderTopWidth};}));
  for(const s of tagStyles){assert.equal(s.font,s.parent);assert.equal(s.bg,'rgba(0, 0, 0, 0)');assert.equal(s.border,'0px');}
 }
 await page.evaluate(()=>window.__sharedMarkdown.unmount());
 // Only the result fragment is presentation. A theme change updates the same mounted nodes.
 const external = [];
 await page.route('**/card-result-probe*', route => { external.push(route.request().url()); return route.abort(); });
 await page.evaluate(async () => {
   const { renderContentItem } = await import('/src/view/renderers.ts');
   const host = document.createElement('div');
   host.id='result-fixture'; host.style='position:fixed;top:0;right:0;width:320px;background:var(--color-bg-primary);padding:12px;z-index:100';
   document.body.append(host);
   const html = `<div style="display:flex;gap:6px;position:fixed;background-image:url('/card-result-probe-bg')" onclick="window.badCard=true">
     <strong style="color:var(--md-color-text);background-color:var(--md-color-bg-light);border:var(--md-bd);border-radius:var(--md-radius)">Styled result</strong>
     <span style="color:var(--md-color-primary)">Selected</span></div>
     <script>window.badCard=true</script><iframe src="/card-result-probe-frame"></iframe><img src="/card-result-probe-img"><a href="/card-result-probe-link">Link</a>`;
   for (const [key,fragment] of [['styled',html],['fallback','<script>window.badCard=true</script>']]) {
     const target = document.createElement('div'); host.append(target);
     const text = 'Plain answer ' + key;
     const metadata = {anywhere_html:{answer_id:key,block:0,text,html:fragment,data:{private:'Hidden state'}}};
     window.__b7.disposes.push(renderContentItem({key,kind:'userMessage',rev:1,text,metadata},target));
   }
 });
 const results = page.locator('#result-fixture');
 const title = results.getByText('Styled result',{exact:true});
 await title.waitFor();
 await results.getByText('Plain answer fallback',{exact:true}).waitFor();
 assert.equal(await results.locator('script,iframe,img,a,[onclick]').count(),0);
 assert.doesNotMatch(await results.innerText(), /Hidden state|Plain answer styled/);
 await title.click();
 const themes = await title.evaluate(el => {
   const saved = document.documentElement.classList.contains('dark');
   const colors = [false,true].map(dark => {
     document.documentElement.classList.toggle('dark',dark);
     const s = getComputedStyle(el), row = getComputedStyle(el.parentElement);
     return {fg:s.color,bg:s.backgroundColor,border:s.borderTopWidth,radius:s.borderTopLeftRadius,
       accent:getComputedStyle(el.nextElementSibling).color,layout:row.display,position:row.position,image:row.backgroundImage};
   });
   document.documentElement.classList.toggle('dark',saved);
   return colors;
 });
 for(const theme of themes){
   assert.equal(theme.layout,'flex'); assert.equal(theme.position,'static'); assert.equal(theme.image,'none');
   assert.equal(theme.border,'1px'); assert.notEqual(theme.radius,'0px');
 }
 for(const key of ['fg','bg','accent']) assert.notEqual(themes[0][key],themes[1][key],key);
 assert.equal(await page.evaluate(()=>window.badCard),undefined);
 await results.getByRole('group').first().hover();
 await results.getByRole('button',{name:'复制消息全文',exact:true}).first().click();
 await page.waitForFunction(()=>window.__copies.at(-1)==='Plain answer styled');
 assert.deepEqual(external,[]);
 await results.evaluate(el=>el.remove());
 await popoverLifetimeChecks(page);
 await composerEntryAlignmentChecks(page);
 await composerPlacementChecks(browser, origin);
 await messageTimeChecks(page);
 assert.deepEqual(errors,[]);await page.evaluate(()=>{window.__b7.disposes.forEach(dispose=>dispose?.());window.__b7.app.unmount();});
 console.log('PASS current renderer user bubble: accessible unread state, command/skill/file tokens, image gallery and complete exact clipboard output; actual composer image preview and current chat image payload preserved; all business writes intercepted');
}finally{await browser.close();}
