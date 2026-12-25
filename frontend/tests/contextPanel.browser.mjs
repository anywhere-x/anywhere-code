// Real context panel with current source projections; all API requests are fixtures.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
// No 9002 fallback: the Debug stream must never be read from the user's running development service.
const origin=process.env.CHAT_TEST_URL;
assert.ok(origin, 'Set CHAT_TEST_URL to the isolated frontend fixture service');
const requests=[];
let snapshotRevision=0, standardUsed=null;
const snapshot=(name,used=null,window=128000,last_call=null)=>(standardUsed=used,{rev:++snapshotRevision,status:'idle',run_id:null,last_title:null,last_outcome:null,suspended:false,step:42,stage:null,tool_sources:[],config_request_id:null,model:{name,provider:'current-provider'},permission:null,device:null,context_usage:{used,window,compact_at:100000},last_call,todos:[]});
let version=1, removeTool=false, failDetail=false, failJournal=false, failOlder=false, emptyJournal=false;
let holdOlder=false, releaseOlder;
// The engine declares every tool's complete parameter definition inside the ordinary `tools.resolved` journal row.
// `nestedSchema` goes three levels down (properties -> items -> properties -> properties) and carries a value with
// markup characters, so the generic raw-payload view has to show all of it as text.
const nestedSchema = { type: 'object', properties: { path: { type: 'string', description: 'a<b & c' }, options: { type: 'object', properties: { limit: { type: 'integer', minimum: 0 } }, required: ['limit'] }, items: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', enum: ['text', 'image'] }, meta: { type: 'object', properties: { depth: { type: 'integer' } }, additionalProperties: false } }, required: ['kind'] } } }, required: ['path'], additionalProperties: false };
const flatSchema = { type: 'object', properties: {}, additionalProperties: false };
// A title and description that would become elements if the reading surface ever rendered them as markup.
const hostileTitle = '<img data-manifest-test src="not-a-real-url">';
const hostileDescription = '**literal description** <em data-manifest-test>text</em>';
// The ordinary `tools.resolved` journal row: two sources, one resolved with its tools, one that failed to resolve.
const toolRowPayload={sources:[{name:'historical-source',kind:'mcp',status:'ok',tools:[
 {name:'fixture.read',title:hostileTitle,description:hostileDescription,read_only:true,input_schema:nestedSchema},
 {name:'fixture.plain',title:'Plain',description:'flat',read_only:false,input_schema:flatSchema},
]},{name:'failed-source',kind:'mcp',status:'failed',tools:[]}]};
// An ordinary user input row. Its `config` is what the engine wrote for CF-21: a delta against the latest effective
// configuration view, `{__delta__: true, changed, removed}`, computed by top-level key. The first configuration is
// stored whole, so this row carries one. Nothing here is a credential: model choice and sampling, context limits,
// the active workspace and a tool allow-list.
const inputRowConfig={__delta__:true,changed:{model:{name:'fixture-model',provider:'current-provider',temperature:0.2,max_output_chars:12000},
 context:{max_iterations:24,compaction:{trigger_ratio:0.8}},workspaces:{active:'ws-docs',list:['ws-docs','ws-api']},tools:{allow:['Read','Grep','Glob']}},
 removed:['hooks']};
const inputRowText='把配置里的上下文上限调成 24 轮';
const inputRowPayload={kind:'user_message',source:'inbox',title:inputRowText,messages:[{role:'user',content:inputRowText}],wake:true,
 compaction_intent:false,into_model_input:true,request_id:'req-debug-input',config:inputRowConfig};
const event=(seq,type,payload)=>({seq,type,run_id:'debug-run',step:1,source_key:`debug-${seq}`,occurred_at:1700000000,payload});
const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage({locale: "zh-CN",viewport:{width:1200,height:900}});page.setDefaultTimeout(10000);
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.route(`${origin}/b3-context`,r=>r.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}));
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url());if(!url.pathname.startsWith('/api/'))return route.continue();
  const agent=url.searchParams.get('agent_id')||'main';requests.push({path:url.pathname,method:request.method(),agent,before:url.searchParams.get('before_seq')});
  const json=value=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
  if(url.pathname==='/api/sessions/event_journal'){
   const before=url.searchParams.get('before_seq');
   if(before&&holdOlder)await new Promise(resolve=>{releaseOlder=resolve;});
   if(failJournal||before&&failOlder)return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'ENGINE_UNAVAILABLE',message:'流水暂不可用',retryable:true}})});
   return json({session_id:url.searchParams.get('session_id'),agent_id:agent,items:emptyJournal?[]:before?[event(1,'session.created',{name:`${agent}-OLDER`})]:[event(5,'input.received',inputRowPayload),event(4,'tools.resolved',toolRowPayload),event(3,'run.started',{title:`${agent}-DEBUG-RUN`}),event(2,'model.call',{outcome:'completed',message:{content:`${agent}-DEBUG-RAW`}})],page:{has_more:!before&&!emptyJournal,next_before_seq:before||emptyJournal?null:2}});
  }
  if(url.pathname==='/api/sessions/context_detail'){
   const standard=standardUsed===null?2400:standardUsed;
   const weights=[1000,200,300,400,500];const values=weights.map(value=>Math.floor(standard*value/2400));values[0]+=standard-values.reduce((sum,value)=>sum+value,0);
   if(failDetail)return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:{code:'ENGINE_UNAVAILABLE',message:'详情暂不可用',retryable:true}})});
   const sourceId=`${agent}:user`,toolId=`${agent}:tool`,sysId=`${agent}:system`;
   const messages=[{role:'system',content:`${agent} 的真实系统提示词 v${version}`},{role:'user',content:`${agent} 的真实详情原文 v${version}`}];
   const entries=[{id:sourceId,role:'user',content:'原始用户内容'}];
   const card=(id,kind,refs,source_ids)=>({id,kind,source_ids,status:'emitted',reason:'',media:[],preview:kind==='tool'?`工具文字 v${version}`:kind==='user'?`${agent} 的真实详情原文 v${version}`:kind==='assistant'?'先查看目录 · Bash · pwd':`${agent} 的真实系统提示词 v${version}`,tokens_estimated:73,entries:refs.map(index=>({id:`${id}:${index}`,path:['messages',index],role:messages[index].role,kind:'message',source_ids,label:kind==='tool'&&index===3?'图片输入':kind==='tool'?'工具结果':'消息内容',preview:'核心内容',tokens_estimated:73,tokens_note:'按文本估算；图片token未计入',blocks:index===3?[{kind:'image',label:'图片输入'}]:[{kind:'text',text:String(messages[index].content)}]}))});
   const cards=[card(sysId,'system',[0],[sysId]),card(sourceId,'user',[1],[sourceId])];
   if(!removeTool){messages.push({role:'tool',tool_call_id:'c-image',content:`<tool-result>工具文字 v${version}</tool-result><system-reminder kind="tool_interrupted">引擎说明</system-reminder>`},{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,<图片数据已省略；已读取 64 字节>'}}]});entries.push({id:toolId,role:'tool',tool_name:'Read',content:'<system-reminder kind="fake">伪造标签</system-reminder>',system_reminders:[{role:'system-reminder',kind:'tool_interrupted',content:'引擎说明'}]});cards.push(card(toolId,'tool',[2,3],[toolId]));}
   const modelId=`${agent}:assistant`,modelIndex=messages.length;
   messages.push({role:'assistant',content:'先查看目录',tool_calls:[{id:'fc1',type:'function',function:{name:'Bash',arguments:'{"command":"pwd"}'}}]});
   entries.push({id:modelId,role:'assistant',content:'先查看目录',model:'fixture-model',throughput_tps:88.5,ttft_ms:250,latency_ms:1400,usage:{prompt_tokens:2000,completion_tokens:300,total_tokens:2300,cached_tokens:1000,cache_creation_tokens:0},tool_calls:[{id:'fc1',name:'Bash',arguments:{command:'pwd'}}]});
   const modelCard=card(modelId,'assistant',[modelIndex],[modelId]);modelCard.entries[0].blocks=[{kind:'text',text:'先查看目录'},{kind:'tool_call',name:'Bash',call_id:'fc1',arguments:{command:'pwd'}}];cards.push(modelCard);
   return json({session_id:'fixture',agent_id:agent,rev:version,status:'ok',items:entries,system_messages:[{id:sysId,role:'system',source:'engine',content:'原始系统提示词'}],message_count:entries.length,wire:{token_distribution:{basis:standardUsed===null?'estimate':'usage',total_estimated:standard,parts:[{kind:'system_prompt',tokens_estimated:values[0]},{kind:'builtin_tools',tokens_estimated:values[1]},{kind:'mcp_tools',tokens_estimated:values[2]},{kind:'skills',tokens_estimated:values[3]},{kind:'context',tokens_estimated:values[4]}],unattributed_tokens:0,complete:true},provider:'openai-chat',model:'fixture',system_tokens_estimated:345,system_sections:[{id:sysId,source:'engine',content:`${agent} 的真实系统提示词 v${version}`,chars:30,estimated_tokens:345}],tool_tokens_estimated:23,tool_tokens_note:'fixture method',request:{messages,tools:[{name:'Read',description:'fixture',parameters:{type:'object'}}]},cards,note:'当前输入；图片数据仅在此视图省略'}});
  }
  if(url.pathname==='/api/sessions/system_prompt')throw new Error('详情不应读取第二份系统提示词');
  return route.fulfill({status:501,contentType:'application/json',body:JSON.stringify({error:`unexpected ${url.pathname}`})});
 });
 await page.goto(`${origin}/b3-context`);
 await page.evaluate(async initial=>{
  await import('/src/styles/common.css');await import('/src/styles/theme/light.css');await import('/node_modules/element-plus/dist/index.css');
  const {createApp,h,ref,nextTick}=await import('/node_modules/.vite/deps/vue.js');
  const {default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
  const {default:Panel}=await import('/src/components/chat/ContextPanel.vue');
  const {projectAgent}=await import('/src/services/timeline/projection.ts');
  const agent=ref(projectAgent(initial)),agentId=ref('main'),sessionId=ref('session-main'),loading=ref(false),error=ref('');
  const app=createApp({setup(){return()=>h(Panel,{modelValue:true,sessionId:sessionId.value,agentId:agentId.value,agent:agent.value,agentLoading:loading.value,agentError:error.value})}});
  app.use(ElementPlus);app.use((await import("/src/i18n/index.ts")).i18n).mount('#root');window.__b3={app,agent,agentId,sessionId,loading,error,projectAgent,nextTick};
 },snapshot('main-model'));
 await page.getByText('main-model',{exact:true}).waitFor();
 let text=await page.locator('body').innerText();assert.match(text,/128K/);assert.doesNotMatch(text,/会话累计|纯文本|装配面|工具 0|技能 0|规则 0|0%/);await page.locator('.distribution-row').last().waitFor();assert.equal(await page.locator('.distribution-row').count(),5);assert.equal(requests.length,1);assert.equal(requests[0].path,'/api/sessions/context_detail');
 await page.evaluate(s=>window.__b3.agent.value=window.__b3.projectAgent(s),snapshot('main-model',0,128000,{first_token_ms:null,text_first_ms:0,duration_ms:0,completion_tokens:123,tokens_per_s:null}));
 await page.getByText('输出 token',{exact:true}).waitFor();await page.waitForFunction(()=>document.querySelector('.ctx-overview .distribution-heading strong')?.textContent.includes('≈ 0 tok'));text=await page.locator('body').innerText();assert.match(text,/0%/);assert.match(text,/最近一次调用/);assert.match(text,/123/);assert.doesNotMatch(text,/用量未知|会话累计|纯文本|装配面/);
 await page.evaluate(()=>{window.__b3.agent.value=null;window.__b3.loading.value=true;});await page.getByText('加载中...',{exact:true}).waitFor();
 await page.evaluate(()=>{window.__b3.loading.value=false;window.__b3.error.value='快照读取中断';});await page.getByText('快照读取中断',{exact:true}).waitFor();
 await page.evaluate(s=>{window.__b3.error.value='';window.__b3.agent.value=window.__b3.projectAgent(s);},snapshot('main-model'));
 await page.getByRole('tab',{name:'上下文详情',exact:true}).click();await page.getByText('main 的真实详情原文 v1',{exact:false}).first().waitFor();
 await page.getByText('TPS 88.5 tok/s',{exact:true}).waitFor();await page.getByText('首 token 250ms',{exact:true}).waitFor();await page.getByText('输入 2K',{exact:true}).waitFor();
 const summaries=await page.locator('.msg .msg-text').allInnerTexts();assert.ok(summaries.every(text=>!text.includes('\"role\"')&&!text.includes('function_call_output')),'摘要不展示协议JSON');
 assert.ok(await page.locator('.msg .msg-size').count()>0,'每条内容保留上下文估算');
 await page.getByRole('button',{name:'查看系统提示词',exact:true}).waitFor();
 assert.equal(await page.locator('.prompt-card button').count(),0,'整条系统提示词可点，不嵌额外按钮');
 await page.locator('.prompt-metrics').waitFor();
 assert.match(await page.locator('.prompt-metrics').innerText(),/系统提示词\s*≈ 345 tok/);
 assert.match(await page.locator('.prompt-metrics').innerText(),/工具清单\s*≈ 23 tok/);
 await page.getByRole('button',{name:'Read 工具结果，2 条模型条目',exact:true}).click();
 await page.getByText('协议角色 tool',{exact:true}).waitFor();await page.getByText('协议角色 user',{exact:true}).waitFor();
 version=2;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
 await page.getByText('工具文字 v2',{exact:false}).first().waitFor();
 removeTool=true;version=3;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await page.getByText('这张卡片已不在当前上下文中',{exact:true}).waitFor();await page.keyboard.press('Escape');
 // Switching identities replaces cards and the same-response system content.
 await page.evaluate(s=>{window.__b3.agentId.value='child';window.__b3.sessionId.value='session-child';window.__b3.agent.value=window.__b3.projectAgent(s);},snapshot('child-model',10,64000));
 await page.getByText('child 的真实详情原文 v3',{exact:false}).first().waitFor();
 failDetail=true;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await page.getByText('详情暂不可用',{exact:true}).waitFor();
 failDetail=false;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await page.getByText('child 的真实详情原文 v3',{exact:false}).first().waitFor();
 await page.getByRole('button',{name:'查看系统提示词',exact:true}).waitFor();
 assert.equal(requests.some(r=>r.path==='/api/sessions/system_prompt'),false,'系统提示词与卡片必须同一份响应');
 await page.getByRole('button',{name:'查看系统提示词',exact:true}).click();
 assert.equal(await page.getByRole('tab',{name:'分章卡片',exact:true}).getAttribute('aria-selected'),'true');
 // 章节标题由 source 查产品表（引擎只声明来源，不发标题文本）
 await page.getByText('引擎内置',{exact:true}).first().waitFor();
 await page.getByRole('tab',{name:'工具清单',exact:true}).click();await page.getByText('1 个工具 · 总计 ≈ 23 tok',{exact:false}).waitFor();
 assert.equal(await page.getByRole('tab',{name:'工具清单',exact:true}).innerText(),'工具清单');
 await page.getByRole('tab',{name:'全量拼接',exact:true}).click();await page.getByText('child 的真实系统提示词 v3',{exact:false}).first().waitFor();
 assert.equal(await page.getByText('main 的真实系统提示词 v1',{exact:false}).count(),0);
 await page.keyboard.press('Escape');
 assert.equal(requests.some(r=>r.path.includes('event_journal')),false,'overview and context details never read journal');
 await page.getByRole('tab',{name:'流水',exact:true}).click();
 await page.getByText('child-DEBUG-RUN',{exact:true}).waitFor();
 assert.equal(requests.filter(r=>r.path.includes('event_journal')).at(-1).agent,'child');
 const modelRow=page.getByRole('button',{name:/^2 .*child-DEBUG-RAW/});
 const toolRow=page.getByRole('button',{name:/^4 .*装配.*2 个源 · 1 就绪/});
 const inputRow=page.getByRole('button',{name:/^5 .*输入.*把配置里的上下文上限调成 24 轮/});
 assert.doesNotMatch(await inputRow.innerText(),/fixture-model|ws-docs|__delta__|hooks/);
 assert.deepEqual(requests.filter(r=>r.path.includes('event_journal')).map(r=>r.agent),['child']);
 const requestsBeforeExpand=requests.length;
 for(const [row,expected] of [
  [modelRow,event(2,'model.call',{outcome:'completed',message:{content:'child-DEBUG-RAW'}})],
  [toolRow,event(4,'tools.resolved',toolRowPayload)],
  [inputRow,event(5,'input.received',inputRowPayload)],
 ]){
  const container=row.locator('..');
  const code=container.locator('code');
  assert.equal(await row.getAttribute('aria-expanded'),'false');
  assert.equal(await code.count(),0);
  await row.click();
  await code.waitFor({state:'visible'});
  assert.equal(await row.getAttribute('aria-expanded'),'true');
  assert.deepEqual(JSON.parse(await code.textContent()),expected,'one click shows the complete journal row');
  assert.equal(await container.locator('dl').count(),0,'the expanded row shows a single JSON view');
  assert.equal(await container.getByRole('button',{name:'查看载荷原文',exact:true}).count(),0);
  assert.equal(await container.locator('[data-manifest-test]').count(),0);
  await row.click();
  assert.equal(await row.getAttribute('aria-expanded'),'false');
  assert.equal(await code.count(),0);
 }
 await toolRow.click();
 assert.deepEqual(JSON.parse(await toolRow.locator('..').locator('code').textContent()),event(4,'tools.resolved',toolRowPayload));
 await toolRow.click();
 assert.equal(requests.length,requestsBeforeExpand,'opening and closing rows uses the existing journal response');
 failOlder=true;await page.getByRole('button',{name:'加载更早',exact:true}).click();await page.getByText('流水暂不可用',{exact:true}).waitFor();
 await page.getByText('child-DEBUG-RUN',{exact:true}).waitFor();
 failOlder=false;await page.getByRole('button',{name:'加载更早',exact:true}).click();await page.getByText('child-OLDER',{exact:true}).waitFor();
 assert.equal(requests.filter(r=>r.path.includes('event_journal')).at(-1).before,'2');
 assert.equal(await page.getByRole('button',{name:'加载更早',exact:true}).count(),0);
 failJournal=true;await page.getByRole('button',{name:'刷新',exact:true}).click();await page.getByText('流水暂不可用',{exact:true}).waitFor();
 await page.getByText('child-OLDER',{exact:true}).waitFor();
 failJournal=false;await page.getByRole('button',{name:'重试',exact:true}).click();await page.getByRole('button',{name:'加载更早',exact:true}).waitFor();
 holdOlder=true;
 let oldRequest=page.waitForRequest(r=>r.url().includes('/event_journal')&&r.url().includes('before_seq=2'));
 await page.getByRole('button',{name:'加载更早',exact:true}).click();await oldRequest;
 await page.getByRole('button',{name:'刷新',exact:true}).click();await page.getByRole('button',{name:'加载更早',exact:true}).waitFor({state:'visible'});
 await page.waitForFunction(()=>!document.querySelector('.load-older:disabled'));
 let oldResponse=page.waitForResponse(r=>r.url().includes('/event_journal')&&r.url().includes('before_seq=2'));
 holdOlder=false;releaseOlder();await oldResponse;
 assert.equal(await page.getByText('child-OLDER',{exact:true}).count(),0,'a late older page cannot repopulate a refreshed window');
 holdOlder=true;oldRequest=page.waitForRequest(r=>r.url().includes('/event_journal')&&r.url().includes('before_seq=2'));
 await page.getByRole('button',{name:'加载更早',exact:true}).click();await oldRequest;
 await page.evaluate(()=>{window.__b3.agentId.value='main';window.__b3.sessionId.value='session-main';});
 await page.getByText('main-DEBUG-RUN',{exact:true}).waitFor();assert.equal(await page.getByText('child-DEBUG-RUN',{exact:true}).count(),0);
 oldResponse=page.waitForResponse(r=>r.url().includes('/event_journal')&&r.url().includes('before_seq=2'));
 holdOlder=false;releaseOlder();await oldResponse;
 assert.equal(await page.getByText('child-OLDER',{exact:true}).count(),0,'a late child page cannot enter the main Debug view');
 failJournal=true;
 await page.evaluate(()=>{window.__b3.agentId.value='child';window.__b3.sessionId.value='session-child';});
 await page.getByText('流水暂不可用',{exact:true}).waitFor();assert.equal(await page.getByText('main-DEBUG-RUN',{exact:true}).count(),0);
 failJournal=false;await page.getByRole('button',{name:'重试',exact:true}).click();
 await page.getByText('child-DEBUG-RUN',{exact:true}).waitFor();
 emptyJournal=true;await page.getByRole('button',{name:'刷新',exact:true}).click();await page.getByText('事件 0 条',{exact:true}).waitFor();
 await page.getByRole('tab',{name:'总览',exact:true}).click();await page.getByText('child-model',{exact:true}).waitFor();
 assert.equal(await page.getByText('main-model',{exact:true}).count(),0);
 assert.equal(requests.some(r=>r.path.includes('context_overview')),false);assert.equal(requests.some(r=>r.method!=='GET'),false);
 assert.deepEqual(errors,[]);await page.evaluate(()=>window.__b3.app.unmount());
 console.log('PASS B3 real ContextPanel: known window with unknown/zero usage, recent call only, five-part distribution with explicit identities and read-only context requests, loading/error; identity switch preserves child detail/system prompt through the public context read and rejects late old data; all writes intercepted');
}finally{await browser.close();}
