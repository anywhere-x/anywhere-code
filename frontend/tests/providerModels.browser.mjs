// Only public API fixtures: no real provider, model invocation or user database.
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from 'node:assert/strict'
import {createEngineConnectionFixture} from './fixtures/engineContext.mjs'
import {createRequire} from 'node:module'
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright')
const origin=process.env.CHAT_TEST_URL||'http://127.0.0.1:9002'
const browser=await chromium.launch({headless:true})
let releaseHeld,releaseCreate,releaseInitialModels,releaseProviderRead,releaseImport
try {
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:1280,height:960}})
 page.setDefaultTimeout(10000)
 const errors=[],unexpected=[],requests=[]
 // Current manual-model defaults (backend/src/data/model-defaults.json): an editable output limit and the product User-Agent.
 const definition={input_types:['text/plain'],capabilities:{tool_calling:true,structured_output:false,reasoning:false},parameters:{max_tokens:8192},extra_body:{},extra_headers:{'User-Agent':'anywhere-code/0.1.0'},response_header_forwarding:{},thinking:{supports_off:true,off:{},levels:[]}}
 const recommendation={...structuredClone(definition),catalog_ref:'fixture/fixture-a',thinking:{supports_off:false,off:{},levels:[{name:'high',extra_body:{reasoning:{effort:'high'}}}]}}
 const makeProvider=(id,name)=>({id,name,provider_type:'openai',base_url:'https://fixture.invalid/v1',api_key_configured:true,enabled:1,created_at:'n',updated_at:'n'})
 let providers=[makeProvider('p','Fixture Provider'),makeProvider('other','Fixture Other')]
 let models=[{id:'already-id',provider_id:'p',model:'already',api_format:'chat',context_size:64000,definition:structuredClone(definition),created_at:'n',updated_at:'n'}]
 let failModelsRefresh=0,failProviderRefresh=0,discoveryFails=false,catalogUnavailable=false,ambiguousRich=false,emptyCandidates=false,emptyList=false,holdP=false,heldResolve
 let createdProviders=0,holdCreate=false,failCreate=0,holdImport=false,failImport=0,importStartedResolve
 let importStarted=new Promise(resolve=>importStartedResolve=resolve)
 let held=new Promise(resolve=>heldResolve=resolve),createStartedResolve
 const createStarted=new Promise(resolve=>createStartedResolve=resolve)
 let firstModelRead=true,holdProviderRead=false,providerReadResolve
 const providerReadStarted=new Promise(resolve=>providerReadResolve=resolve)
 function visibleModels(){return models.map(model=>({...model,provider_type:'openai',provider_enabled:1,multimodal:model.definition.input_types.some(type=>type.startsWith('image/')),thinking_options:model.definition.thinking.levels.map(level=>({value:level.name,label:level.name}))}))}
 const richModelNames=['fixture-c','fixture-d','fixture-e']
 // Deliberately distinct DeepSeek/GPT/Kimi-style suggestions: blank definitions hide lost configuration.
 function richItems(format){return richModelNames.map((model,index)=>{
  const responses=format==='responses',efforts=index===1?['low','high']:index===2?['balanced','deep']:['enabled']
  const wire=(effort)=>({parameters:{temperature:0.1*(index+1),max_tokens:4096*(index+1)},extra_body:responses?{reasoning:{effort},store:false}:{thinking:{type:effort==='off'?'disabled':'enabled',budget_tokens:1024*(index+1)},reasoning_effort:effort},extra_headers:{'X-Fixture-Model':model,'X-Fixture-Protocol':format},response_header_forwarding:{'x-request-id':`x-fixture-${index}`}})
  return {model,context_size:[128000,1050000,256000][index]+(responses?0:32000),definition:{catalog_ref:`fixture/${model}/${format}`,input_types:index===0?['text/plain']:['text/plain','image/png',...(index===2?['image/jpeg']:[])],capabilities:{tool_calling:index!==2,structured_output:index===1,reasoning:true},...wire('base'),thinking:{supports_off:index!==1,off:index===1?{}:wire('off'),...(index===2?{off_position:1}:{}),levels:efforts.map(name=>({name,...wire(name)}))}}}
 })}
 function conflictingItem(item){
  const candidate={id:`fixed-vendor/${item.model}`,provider_id:'fixed-vendor',provider_name:'Fixed Vendor',model:item.model,name:item.model,context_size:item.context_size,definition:structuredClone(item.definition)}
  const other={...structuredClone(candidate),id:`other-vendor/${item.model}`,provider_id:'other-vendor',provider_name:'Other Vendor',context_size:32000,definition:{...structuredClone(definition),catalog_ref:`other-vendor/${item.model}`,extra_headers:{'X-Other':'yes'}}}
  return {...item,context_size:200000,definition:structuredClone(definition),catalog_match:'ambiguous',candidates:emptyCandidates?[]:[other,candidate]}
 }
 const previews=[]
 function discovered(id,format){
  if(emptyList)return {catalog_source:'cache',items:[]}
  const suggestions=id.startsWith('new')?richItems(format):id==='other'?[{model:'other-only',context_size:200000,definition:structuredClone(definition)},...richItems(format)]:['already','fixture-a','fixture-b'].map(model=>({model,context_size:model==='fixture-a'?64000:200000,definition:model==='fixture-a'?structuredClone(recommendation):{...structuredClone(definition),catalog_ref:`fixture/${model}`}}))
  return {catalog_source:catalogUnavailable?'unavailable':'cache',items:suggestions.map(item=>({...item,...(catalogUnavailable?{context_size:200000,definition:structuredClone(definition)}:{}),already_added:models.some(row=>row.provider_id===id&&row.model===item.model&&row.api_format===format),catalog_match:catalogUnavailable?'unmatched':item.definition.catalog_ref?'matched':'unmatched',...(!catalogUnavailable&&(item.model==='fixture-a'||ambiguousRich&&item.model==='fixture-c')?conflictingItem(item):{})}))}
 }
 page.on('pageerror',error=>errors.push(error.message))
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname
  if(!path.startsWith('/api/'))return route.continue()
  const body=req.method()==='GET'?null:req.postDataJSON()
  requests.push({path,method:req.method(),body,url:req.url()})
  const json=(value,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(value)})
  if(path==='/api/auth/me')return json({authEnabled:false,user:{userId:'fixture',username:'fixture',displayName:'Fixture'}})
  if(path==='/api/engine-connections')return json({connections:[createEngineConnectionFixture('fixture')]})
  if(path==='/api/providers'){
   if(holdProviderRead){holdProviderRead=false;const snapshot=structuredClone(providers);return new Promise(resolve=>{releaseProviderRead=async()=>{await json({items:snapshot});resolve()};providerReadResolve()})}
   if(failProviderRefresh){failProviderRefresh--;return json({error:'fixture refresh unavailable'},503)}
   return json({items:providers})
  }
  if(path==='/api/providers/models/preview'){
   assert.equal(req.method(),'POST')
   assert.equal(body.provider_type,'openai')
   assert.ok(['chat','responses'].includes(body.api_format))
   assert.equal(Object.hasOwn(body,'name'),false,'preview sends only draft connection configuration')
   if(discoveryFails)return json({code:'PROVIDER_MODELS_UNSUPPORTED',error:'该端点不支持模型列表，可手动添加。',retryable:false},502)
   const preview=discovered('new',body.api_format)
   preview.items=preview.items.map(item=>({...item,already_added:false}))
   assert.ok(preview.items.every(item=>!item.already_added))
   previews.push({format:body.api_format,...structuredClone(preview)})
   return json(preview)
  }
  if(path==='/api/providers/create-with-models'){
   assert.equal(req.method(),'POST')
   assert.match(body.request_id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
   if(failCreate){failCreate--;return json({error:'fixture create unavailable'},503)}
   const id=++createdProviders===1?'new':`new-${createdProviders}`
   providers.push({...makeProvider(id,body.name),provider_type:body.provider_type,base_url:body.base_url||'',api_key_configured:!!body.api_key})
   const created=body.models.items.map(item=>{
    const model={...structuredClone(item),id:'created-'+models.length,provider_id:id,api_format:body.models.api_format,created_at:'n',updated_at:'n'}
    models.push(model);return {id:model.id,model:model.model}
   })
   const result={id,created:true,models:{created,skipped:[]}}
   if(holdCreate){holdCreate=false;failProviderRefresh=1;return new Promise(resolve=>{releaseCreate=async()=>{await json(result);resolve()};createStartedResolve()})}
   return json(result)
  }
  const discovery=path.match(/^\/api\/providers\/([^/]+)\/models$/)
  if(discovery){
   const id=discovery[1],format=url.searchParams.get('api_format')||'chat'
   if(discoveryFails)return json({code:'PROVIDER_MODELS_UNSUPPORTED',error:'该端点不支持模型列表，可手动添加。',retryable:false},502)
   if(id==='p'&&holdP&&format==='chat')return new Promise(resolve=>{releaseHeld=async()=>{await json(discovered(id,format));resolve()};heldResolve()})
   return json(discovered(id,format))
  }
  const importing=path.match(/^\/api\/providers\/([^/]+)\/models\/import$/)
  if(importing){
   if(holdImport){await new Promise(resolve=>{releaseImport=resolve;importStartedResolve()});holdImport=false;releaseImport=null}
   if(failImport){failImport--;return json({error:'fixture import unavailable'},503)}
   const created=[],skipped=[]
   for(const item of body.items){
    const old=models.find(model=>model.provider_id===importing[1]&&model.model===item.model&&model.api_format===body.api_format)
    if(old){skipped.push({id:old.id,model:old.model});continue}
    const model={...structuredClone(item),id:'created-'+models.length,provider_id:importing[1],api_format:body.api_format,created_at:'n',updated_at:'n'}
    models.push(model);created.push({id:model.id,model:model.model})
   }
   failModelsRefresh=1;return json({created,skipped})
  }
  if(path==='/api/models'){
   if(firstModelRead){firstModelRead=false;const snapshot=structuredClone(visibleModels());return new Promise(resolve=>{releaseInitialModels=async()=>{await json({items:snapshot});resolve()}})}
   if(failModelsRefresh){failModelsRefresh--;return json({error:'fixture refresh unavailable'},503)}
   return json({items:visibleModels()})
  }
  if(path==='/api/models/available')return json({items:visibleModels()})
  if(path==='/api/models/update'){models=models.map(model=>model.id===body.id?{...model,...body}:model);return json({id:body.id,updated:true})}
  if(path==='/api/models/catalog'){
   assert.equal(url.searchParams.get('provider_id'),'p')
   if(url.searchParams.get('query')==='fixture-b'){
    const entry={id:'fixture/fixture-b',provider_id:'fixture',provider_name:'Fixture',model:'fixture-b',name:'Fixture B',context_size:1050000,definition:{...structuredClone(recommendation),catalog_ref:'fixture/fixture-b',input_types:['text/plain','image/png']}}
    return json({source:'cache',items:[{...entry,id:'other/fixture-b',context_size:200000,definition:structuredClone(definition)},entry],recommendation:entry})
   }
   return json({source:'unavailable',items:[],recommendation:null})
  }
  if(path==='/api/settings')return json({})
  if(path==='/api/permission/presets')return json({presets:[]})
  if(path==='/api/devices')return json({items:[],default_device_id:null})
  if(path==='/api/devices/status')return json({devices:[],engine_reachable:true})
  if(path==='/api/sessions/status')return json({items:[],server_time:new Date().toISOString()})
  if(isSessionCatalogRequest(path))return fulfillSessionCatalog(route,[])
  if(['/api/projects','/api/tools','/api/skills'].includes(path))return json({items:[],total:0})
  unexpected.push(path);return json({},501)
 })
 async function nextFrame(){await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))}
 async function setCheckbox(scope,name,checked=true){
  const checkbox=scope.getByRole('checkbox',{name,exact:true})
  if(await checkbox.isChecked()!==checked)await scope.getByText(name,{exact:true}).click()
  assert.equal(await checkbox.isChecked(),checked)
 }
 async function selectSource(scope,model,label){
  const checkbox=scope.getByRole('checkbox',{name:model,exact:true}),checked=await checkbox.isChecked()
  const source=scope.getByLabel(`${model} 配置来源`,{exact:true})
  await source.focus();await source.press('ArrowDown')
  const listbox=page.locator(`[id="${await source.getAttribute('aria-controls')}"]`)
  assert.equal(await listbox.getByRole('option').count(),2,'source choices contain exactly the two actual candidates, with no default fallback')
  await listbox.getByRole('option',{name:label,exact:true}).click()
  assert.equal(await checkbox.isChecked(),checked,'choosing configuration never toggles model selection')
 }
 const importItems=items=>items.map(({model,context_size,definition})=>({model,context_size,definition}))
 const chosenItems=items=>items.map(item=>item.catalog_match==='ambiguous'?{model:item.model,...importItems([item.candidates.find(candidate=>candidate.provider_id==='fixed-vendor')])[0]}:importItems([item])[0])
 async function assertEditorJson(region,expected,message){
  const content=region.locator('.cm-content');await content.waitFor({state:'visible'})
  const actual=await content.evaluate(async element=>{
   const {EditorView}=await import('/node_modules/.vite/deps/@codemirror_view.js')
   return JSON.parse(EditorView.findFromDOM(element).state.doc.toString())
  })
  assert.deepEqual(actual,expected,message)
 }
 const wireOnly=value=>Object.fromEntries(['parameters','extra_body','extra_headers','response_header_forwarding'].filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]))
 async function verifyRichEditors(expected,providerId){
  for(const item of expected){
   const persisted=models.find(model=>model.provider_id===providerId&&model.model===item.model)
   assert.deepEqual({model:persisted.model,context_size:persisted.context_size,definition:persisted.definition},item,`${providerId}/${item.model} retains the complete discovery payload`)
   await page.getByRole('button',{name:`编辑模型 ${item.model}`,exact:true}).click()
   const editor=page.getByRole('region',{name:'模型编辑',exact:true})
   const context=await editor.getByLabel('上下文窗口').inputValue(),units={K:1000,M:1000000}
   assert.equal(parseFloat(context)*(units[context.slice(-1)]||1),item.context_size)
   assert.equal(await editor.getByRole('checkbox',{name:'图片',exact:true}).isChecked(),item.definition.input_types.some(type=>type.startsWith('image/')))
   await editor.getByRole('tab',{name:'请求配置',exact:true}).click()
   await assertEditorJson(editor.getByRole('region',{name:'请求配置 JSON',exact:true}),wireOnly(item.definition),`${item.model} base request JSON`)
   await editor.getByRole('tab',{name:'思考配置',exact:true}).click()
   const levels=editor.getByRole('group',{name:'思考等级列表',exact:true})
   assert.equal(await levels.getByRole('button').count(),item.definition.thinking.levels.length+Number(item.definition.thinking.supports_off))
   const expectedOrder=item.definition.thinking.levels.map(level=>level.name)
   if(item.definition.thinking.supports_off)expectedOrder.splice(item.definition.thinking.off_position??0,0,'不思考')
   assert.deepEqual((await levels.getByRole('button').allTextContents()).map(text=>text.trim()),expectedOrder,`${item.model} preserves thinking level order and off position`)
   const configurations=[...item.definition.thinking.levels,...(item.definition.thinking.supports_off?[{name:'不思考',...item.definition.thinking.off}]:[])]
   for(const level of configurations){
    await levels.getByRole('button',{name:level.name,exact:true}).click()
    await assertEditorJson(editor.getByRole('region',{name:'思考配置 JSON',exact:true}),wireOnly(level),`${item.model}/${level.name} thinking request JSON`)
   }
   await editor.getByRole('button',{name:'返回模型列表',exact:true}).click();await editor.waitFor({state:'hidden'})
  }
 }
 async function currentStep(dialog,label){
  const steps=dialog.getByLabel('添加供应商步骤',{exact:true})
  const labels=['选择接口','填写连接','选择模型','确认添加'],text=await steps.innerText()
  for(const title of labels)assert.equal(await steps.getByText(title,{exact:true}).count(),1)
  assert.deepEqual(labels.map(title=>text.indexOf(title)),labels.map(title=>text.indexOf(title)).sort((a,b)=>a-b),'wizard orders model selection before final confirmation')
  assert.equal(await steps.locator('[aria-current="step"]').count(),1)
  assert.ok((await steps.locator('[aria-current="step"]').innerText()).includes(label),`current step is ${label}`)
 }
 async function smallScreen(dialog,buttons,screenshot,checkNameFocus=false){
  await page.setViewportSize({width:420,height:620})
  for(const theme of ['light','dark']){
   await page.evaluate(theme=>document.documentElement.classList.toggle('dark',theme==='dark'),theme)
   await nextFrame()
   await page.evaluate(()=>Promise.all(document.getAnimations().filter(animation=>animation.effect?.getComputedTiming().iterations!==Infinity).map(animation=>animation.finished.catch(()=>{}))))
   const geometry=await dialog.evaluate(el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,scroll:el.scrollWidth,width:el.clientWidth}})
   assert.ok(geometry.x>=0&&geometry.y>=0&&geometry.right<=420&&geometry.bottom<=620,`${theme} dialog fits 420x620: ${JSON.stringify(geometry)}`)
   assert.ok(geometry.scroll<=geometry.width+1,`${theme} dialog has no horizontal overflow`)
   for(const name of buttons){
    const button=dialog.getByRole('button',{name,exact:true});await button.waitFor({state:'visible'})
    const r=await button.boundingBox();assert.ok(r&&r.x>=0&&r.y>=0&&r.x+r.width<=420&&r.y+r.height<=620,`${theme} ${name} remains in the viewport: ${JSON.stringify(r)}`)
   }
   if(checkNameFocus){
    const name=dialog.getByLabel('供应商名称',{exact:true})
    await name.focus()
    const focus=await name.evaluate(el=>{
     const style=getComputedStyle(el),probe=document.createElement('span')
     probe.style.color='var(--color-primary)';el.parentElement.append(probe)
     const primary=getComputedStyle(probe).color;probe.remove()
     return {outline:style.outlineStyle,border:style.borderColor,width:style.borderWidth,primary,focused:document.activeElement===el}
    })
    assert.equal(focus.focused,true)
    assert.equal(focus.outline,'none',`${theme} name input has no outer focus outline`)
    assert.equal(focus.border,focus.primary,`${theme} name input uses the theme primary focus border`)
    assert.equal(focus.width,'1px',`${theme} focus preserves a 1px border`)
    await page.screenshot({path:theme==='light'?'/tmp/provider-create-input-focus.png':'/tmp/provider-create-input-focus-dark.png',fullPage:true,animations:'disabled'})
   }
   if(screenshot)await page.screenshot({path:theme==='light'?screenshot:screenshot.replace('.png','-dark.png'),fullPage:true,animations:'disabled'})
  }
  await page.evaluate(()=>document.documentElement.classList.remove('dark'))
  await page.setViewportSize({width:1280,height:960})
 }
 async function importGuards(dialog,closeName){
  assert.equal(await dialog.getByRole('button',{name:closeName,exact:true}).isDisabled(),true)
  assert.equal(await dialog.getByRole('button',{name:/^(Close this dialog|关闭此对话框)$/}).count(),0,'X is unavailable during import')
  await page.keyboard.press('Escape');assert.equal(await dialog.isVisible(),true,'Escape cannot dismiss an import')
  await page.evaluate(()=>{location.hash='/settings/appearance'})
  await page.waitForURL('**/#/settings/models')
  await nextFrame();assert.equal(await dialog.isVisible(),true,'route navigation cannot unmount an import')
 }
 await page.goto(`${origin}/#/settings/models`)
 const background=await page.getByRole('button',{name:'获取模型',exact:true}).elementHandle()
 await page.getByRole('button',{name:'获取模型',exact:true}).click()
 let discoveryDialog=page.getByRole('dialog',{name:'从端点添加模型',exact:true})
 let panel=discoveryDialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByText('already',{exact:true}).waitFor()
 assert.equal(await panel.getByRole('checkbox',{name:'already',exact:true}).isDisabled(),true)
 assert.equal(await panel.getByRole('group',{name:'端点模型列表',exact:true}).count(),1)
 assert.equal(await discoveryDialog.count(),1,'existing-provider discovery uses an independent dialog')
 assert.equal(await background.evaluate(el=>el.isConnected),true,'the background model-list controls stay mounted')
 assert.equal(await panel.getByRole('button',{name:'取消',exact:true}).count(),0,'cancel belongs to the dialog footer')
 holdP=true;held=new Promise(resolve=>heldResolve=resolve)
 await panel.getByRole('button',{name:'刷新',exact:true}).click();await held
 await panel.getByLabel('API 格式').focus();await panel.getByLabel('API 格式').press('ArrowDown')
 await page.getByRole('option',{name:'Responses API',exact:true}).click()
 await panel.getByText('already',{exact:true}).waitFor()
 assert.equal(await panel.getByRole('checkbox',{name:'already',exact:true}).isDisabled(),false)
 const oldFormat=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/providers/p/models'&&new URL(response.url()).searchParams.get('api_format')==='chat')
 await releaseHeld();releaseHeld=null;await(await oldFormat).finished()
 await page.evaluate(()=>new Promise(requestAnimationFrame))
 assert.equal(await panel.getByRole('checkbox',{name:'already',exact:true}).isDisabled(),false,'late results from an older API format cannot change the current list')
 holdP=false
 emptyCandidates=true
 const emptyCandidateResponse=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/providers/p/models'&&new URL(response.url()).searchParams.get('api_format')==='responses')
 await panel.getByRole('button',{name:'刷新',exact:true}).click()
 const emptyCandidateResult=await(await emptyCandidateResponse).json()
 assert.deepEqual(emptyCandidateResult.items.find(item=>item.model==='fixture-a').candidates,[])
 await nextFrame()
 await panel.getByText('fixture-a',{exact:true}).waitFor()
 await panel.getByLabel('搜索模型').fill('fixture-')
 await panel.getByText('全选当前结果',{exact:true}).click()
 assert.equal(await panel.getByRole('checkbox',{name:'fixture-a',exact:true}).isDisabled(),true,'an ambiguous model with no actual candidates cannot be selected')
 assert.equal(await panel.getByRole('checkbox',{name:'fixture-a',exact:true}).isChecked(),false,'select-all excludes an empty candidate list')
 assert.equal(await panel.getByRole('checkbox',{name:'fixture-b',exact:true}).isChecked(),true,'select-all still includes a matched recommendation')
 assert.equal(await panel.getByRole('button',{name:'添加所选（1）',exact:true}).isDisabled(),false,'only the matched model contributes to a valid selection')
 assert.equal(await panel.getByLabel('fixture-a 配置来源',{exact:true}).count(),0,'an empty candidate list exposes no source dropdown or default configuration')
 await panel.getByText('未找到合适的配置规则，请手动配置',{exact:true}).waitFor()
 emptyCandidates=false
 await panel.getByRole('button',{name:'刷新',exact:true}).click()
 await panel.getByText('fixture-a',{exact:true}).waitFor()
 await panel.getByLabel('搜索模型').fill('fixture-')
 await panel.getByText('全选当前结果',{exact:true}).click()
 await panel.getByRole('button',{name:'添加所选（2）',exact:true}).waitFor()
 assert.equal(await panel.getByRole('button',{name:'添加所选（2）',exact:true}).isDisabled(),true,'ambiguous checked models require an explicit source')
 await panel.getByRole('status').filter({hasText:'请选择配置来源'}).waitFor()
 await selectSource(panel,'fixture-a','Fixed Vendor · 64K')
 await page.mouse.move(10,10)
 await smallScreen(discoveryDialog,['刷新','手动添加','添加所选（2）','取消'],'/tmp/provider-model-discovery.png')
 holdImport=true
 await panel.getByRole('button',{name:'添加所选（2）',exact:true}).click();await importStarted
 await importGuards(discoveryDialog,'取消')
 assert.equal(await panel.getByLabel('fixture-a 配置来源',{exact:true}).isDisabled(),true,'configuration source is locked during import')
 releaseImport()
 await panel.getByRole('button',{name:'重试刷新',exact:true}).waitFor()
 assert.equal(await panel.getByLabel('fixture-a 配置来源',{exact:true}).isDisabled(),true,'configuration source stays locked after the import receipt')
 await panel.getByRole('button',{name:'重试刷新',exact:true}).click()
 await panel.waitFor({state:'hidden'})
 await releaseInitialModels();releaseInitialModels=null
 await page.evaluate(()=>new Promise(requestAnimationFrame))
 assert.equal(await page.getByRole('button',{name:'编辑模型 fixture-a',exact:true}).count(),1,'a late pre-import model list cannot erase newly added models')
 assert.equal(await page.getByRole('alert').filter({hasText:'Cache request superseded'}).count(),0)
 assert.equal(requests.filter(req=>req.path.endsWith('/models/import')).length,1,'refresh retries do not repeat the import')
 const imported=requests.find(req=>req.path.endsWith('/models/import')).body
 assert.equal(imported.api_format,'responses');assert.deepEqual(imported.items.map(item=>item.model),['fixture-a','fixture-b'])
 assert.deepEqual(imported.items[0],{model:'fixture-a',context_size:64000,definition:recommendation},'existing-provider import copies the selected supplier entry in full and keeps the endpoint model ID')
 assert.equal(models.length,3)
 await page.getByRole('button',{name:'编辑模型 fixture-a',exact:true}).click()
 const editor=page.getByRole('region',{name:'模型编辑',exact:true})
 assert.equal(await editor.getByLabel('上下文窗口').inputValue(),'64K')
 await editor.getByLabel('上下文窗口').fill('96K')
 await editor.getByRole('button',{name:'保存',exact:true}).click();await editor.waitFor({state:'hidden'})
 assert.equal(models.find(model=>model.model==='fixture-a').context_size,96000)
 await page.getByRole('button',{name:'编辑模型 fixture-b',exact:true}).click()
 const defaulted=page.getByRole('region',{name:'模型编辑',exact:true})
 assert.equal(await defaulted.getByLabel('上下文窗口').inputValue(),'200K')
 await defaulted.getByRole('button',{name:'重新应用目录推荐值',exact:true}).click()
 await page.waitForFunction(()=>Array.from(document.querySelectorAll('input')).some(input=>input.value==='1.05M'))
 assert.equal(await defaulted.getByLabel('上下文窗口').inputValue(),'1.05M')
 assert.equal(await defaulted.getByRole('checkbox',{name:'图片',exact:true}).isChecked(),true)
 await defaulted.getByRole('button',{name:'保存',exact:true}).click();await defaulted.waitFor({state:'hidden'})
 assert.equal(models.find(model=>model.model==='fixture-b').context_size,1050000)

 const backgroundModel=await page.getByRole('button',{name:'编辑模型 fixture-a',exact:true}).elementHandle()
 await page.getByRole('button',{name:'获取模型',exact:true}).click()
 panel=page.getByRole('region',{name:'从端点添加模型',exact:true})
 assert.equal(await backgroundModel.evaluate(el=>el.isConnected),true,'opening discovery preserves the mounted background model row')
 await panel.getByLabel('API 格式').focus();await panel.getByLabel('API 格式').press('ArrowDown')
 await page.getByRole('option',{name:'Responses API',exact:true}).click()
 await panel.getByText('fixture-a',{exact:true}).waitFor()
 assert.equal(await panel.getByRole('checkbox',{name:'fixture-a',exact:true}).isDisabled(),true,'saved models are marked on the next discovery')
 await discoveryDialog.getByRole('button',{name:'取消',exact:true}).click()
 discoveryFails=true
 await page.getByRole('button',{name:'获取模型',exact:true}).click()
 panel=page.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByRole('alert').waitFor()
 discoveryFails=false
 await panel.getByRole('button',{name:'刷新',exact:true}).click()
 await panel.getByText('already',{exact:true}).waitFor()
 discoveryFails=true
 await panel.getByRole('button',{name:'刷新',exact:true}).click()
 await panel.getByRole('alert').waitFor()
 assert.ok(page.url().endsWith('/settings/models'),'upstream errors do not log out the user')
 const manualDialogNode=await discoveryDialog.elementHandle()
 await panel.getByRole('button',{name:'手动添加',exact:true}).click()
 assert.equal(await page.getByRole('region',{name:'模型编辑',exact:true}).count(),0,'manual discovery stays inside the same dialog')
 await panel.getByLabel('模型 ID',{exact:true}).fill('manual-existing')
 await panel.getByLabel('上下文窗口',{exact:true}).fill('128K')
 await panel.getByRole('button',{name:'获取模型',exact:true}).click()
 await panel.getByRole('alert').waitFor()
 await panel.getByRole('button',{name:'手动添加',exact:true}).click()
 await panel.getByLabel('模型 ID',{exact:true}).fill('manual-existing')
 await panel.getByLabel('上下文窗口',{exact:true}).fill('128K')
 await panel.getByLabel('API 格式').focus();await panel.getByLabel('API 格式').press('ArrowDown')
 await page.getByRole('option',{name:'Responses API',exact:true}).click()
 await smallScreen(discoveryDialog,['获取模型','添加模型','取消'])
 assert.equal(await manualDialogNode.evaluate(el=>el.isConnected),true,'manual form reuses the discovery dialog')
 failImport=1
 const beforeManual=requests.filter(req=>req.path.endsWith('/models/import')).length
 await panel.getByRole('button',{name:'添加模型',exact:true}).click()
 await panel.getByRole('alert').filter({hasText:'fixture import unavailable'}).waitFor()
 assert.equal(await panel.getByLabel('模型 ID',{exact:true}).inputValue(),'manual-existing','failed imports retain manual input')
 assert.equal(await discoveryDialog.getByRole('button',{name:'取消',exact:true}).isDisabled(),false)
 await panel.getByRole('button',{name:'添加模型',exact:true}).click()
 await panel.getByRole('button',{name:'重试刷新',exact:true}).waitFor()
 const manualRequest=requests.filter(req=>req.path.endsWith('/models/import')).at(-1)
 assert.deepEqual(manualRequest.body,{api_format:'responses',items:[{model:'manual-existing',context_size:128000,definition}]},'manual import uses the shared manual-model defaults and the selected context/format')
 await panel.getByRole('button',{name:'重试刷新',exact:true}).click()
 await discoveryDialog.waitFor({state:'hidden'})
 assert.equal(requests.filter(req=>req.path.endsWith('/models/import')).length,beforeManual+2,'only failed writes are repeated; a receipt retries refresh without importing again')
 discoveryFails=false
 const createRequests=()=>requests.filter(req=>req.path==='/api/providers/create-with-models')
 const importRequests=()=>requests.filter(req=>req.path.endsWith('/models/import'))
 const providerCountBeforeDrafts=providers.length,importsBeforeDrafts=importRequests().length
 function assertDraftOnly(){
  assert.equal(providers.length,providerCountBeforeDrafts,'preview and model selection never persist a provider')
  assert.equal(createRequests().length,0,'only final confirmation may create a provider')
  assert.equal(importRequests().length,importsBeforeDrafts,'draft selection never calls existing-provider import')
  assert.equal(requests.filter(req=>req.path==='/api/providers/create'||req.path==='/api/providers/update').length,0,'retired create/update flow is not used')
 }
 async function openDraft(name){
  await page.getByRole('button',{name:'添加供应商',exact:true}).first().click()
  const dialog=page.getByRole('dialog',{name:'添加模型供应商',exact:true})
  await dialog.getByLabel('供应商名称',{exact:true}).fill(name)
  await dialog.getByRole('button',{name:'下一步',exact:true}).click()
  await dialog.getByLabel('Base URL').fill('https://new-fixture.invalid/v1')
  await dialog.getByLabel('API Key').fill('fixture-client-key')
  await dialog.getByRole('button',{name:'下一步',exact:true}).click()
  await currentStep(dialog,'选择模型')
  return dialog
 }
 async function cancelDraft(dialog){
  await dialog.getByRole('button',{name:'取消',exact:true}).click()
  await page.getByRole('button',{name:'放弃更改',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  assertDraftOnly()
 }
 // Cancelling at either draft stage must leave both provider and model storage untouched.
 let dialog=await openDraft('Fixture Cancel Models')
 panel=dialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByText('fixture-c',{exact:true}).waitFor()
 await panel.getByText('fixture-c',{exact:true}).click()
 assertDraftOnly()
 await cancelDraft(dialog)
 dialog=await openDraft('Fixture Cancel Review')
 panel=dialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByText('fixture-c',{exact:true}).waitFor()
 await panel.getByText('fixture-c',{exact:true}).click()
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'确认添加')
 assertDraftOnly()
 await cancelDraft(dialog)
 holdProviderRead=true
 await page.getByRole('button',{name:'刷新设置',exact:true}).click()
 await providerReadStarted
 await page.getByRole('button',{name:'添加供应商',exact:true}).first().click()
 dialog=page.getByRole('dialog',{name:'添加模型供应商',exact:true})
 const wizardNode=await dialog.elementHandle()
 await currentStep(dialog,'选择接口')
 await smallScreen(dialog,['取消','下一步'],'/tmp/provider-create-steps.png',true)
 await dialog.getByLabel('供应商名称',{exact:true}).fill('Fixture New')
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'填写连接')
 await smallScreen(dialog,['取消','上一步','下一步'])
 await dialog.getByLabel('Base URL').fill('https://new-fixture.invalid/v1')
 await dialog.getByLabel('API Key').fill('fixture-client-key')
 catalogUnavailable=true
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'选择模型')
 panel=dialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByText('fixture-c',{exact:true}).waitFor()
 const unavailableMessage='配置规则获取失败，暂时无法自动配置。'
 await panel.getByRole('alert').filter({hasText:unavailableMessage}).waitFor()
 for(const model of richModelNames){
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isDisabled(),true,'unavailable rules cannot be bulk-selected')
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),false)
 }
 assert.equal(await panel.getByRole('checkbox',{name:'全选当前结果',exact:true}).isDisabled(),true)
 assert.equal(await panel.getByRole('checkbox').count(),4,'unavailable rules expose no default-configuration acknowledgement')
 assert.equal(await panel.getByRole('combobox').count(),1,'unavailable rules expose only the API format selector')
 assert.equal(await dialog.getByRole('button',{name:'下一步',exact:true}).isDisabled(),false,'zero selection still permits creating only the provider')
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'确认添加')
 await dialog.getByRole('button',{name:'上一步',exact:true}).click()
 const manualPanelNode=await panel.elementHandle()
 await panel.getByRole('button',{name:'手动添加',exact:true}).click()
 assert.equal(await page.getByRole('dialog',{name:'添加模型',exact:true}).count(),0,'unavailable rules switch to manual input inside the same wizard')
 assert.equal(await manualPanelNode.evaluate(el=>el.isConnected),true)
 assert.equal(await dialog.getByRole('button',{name:'下一步',exact:true}).isDisabled(),true,'manual input requires a model ID')
 await panel.getByLabel('模型 ID',{exact:true}).fill('explicit-manual-draft')
 await panel.getByLabel('上下文窗口',{exact:true}).fill('128K')
 assert.equal(await dialog.getByRole('button',{name:'下一步',exact:true}).isDisabled(),false,'explicit manual ID/context does not depend on catalogue rules')
 await panel.getByRole('button',{name:'获取模型',exact:true}).click()
 await panel.getByRole('alert').filter({hasText:unavailableMessage}).waitFor()
 discoveryFails=true
 const failedConfigurationRetry=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/providers/models/preview'&&response.status()===502)
 await panel.getByRole('button',{name:'重新获取配置规则',exact:true}).click()
 await(await failedConfigurationRetry).finished()
 await panel.getByRole('alert').filter({hasText:'该端点不支持模型列表，可手动添加。'}).waitFor()
 await panel.getByRole('alert').filter({hasText:unavailableMessage}).waitFor()
 for(const model of richModelNames){
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isDisabled(),true)
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),false,'failed rule fetching cannot select models without rules')
 }
 assert.equal(await dialog.getByRole('button',{name:'下一步',exact:true}).isDisabled(),false,'failed catalogue retries still permit a provider-only draft')
 assertDraftOnly()
 discoveryFails=false
 catalogUnavailable=false
 ambiguousRich=true
 await panel.getByRole('button',{name:'重新获取配置规则',exact:true}).click()
 await panel.getByRole('alert').filter({hasText:unavailableMessage}).waitFor({state:'hidden'})
 for(const model of richModelNames){
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isDisabled(),false,'recovered recommendations can be selected')
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),false,'recovery does not automatically select models')
  await setCheckbox(panel,model)
 }
 assertDraftOnly()
 const preview=requests.filter(req=>req.path==='/api/providers/models/preview').at(-1)
 assert.deepEqual(preview.body,{provider_type:'openai',base_url:'https://new-fixture.invalid/v1',api_key:'fixture-client-key',api_format:'chat'})
 assert.equal(await page.getByRole('dialog',{name:'从端点添加模型',exact:true}).count(),0,'draft discovery stays inside the wizard')
 assert.equal(await panel.getByRole('button',{name:/添加所选/}).count(),0,'draft selection has no import action')
 const chatPreview=previews.at(-1)
 assert.deepEqual(chosenItems(chatPreview.items),richItems('chat'))
 assert.equal(await dialog.getByRole('button',{name:'下一步',exact:true}).isDisabled(),true,'a newly ambiguous recommendation requires an explicit supplier')
 await selectSource(panel,'fixture-c','Fixed Vendor · 160K')
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'确认添加')
 await dialog.getByRole('button',{name:'上一步',exact:true}).click()
 for(const model of richModelNames)assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),true,'review/back retains all chat selections')
 await panel.getByLabel('API 格式').focus();await panel.getByLabel('API 格式').press('ArrowDown')
 await page.getByRole('option',{name:'Responses API',exact:true}).click()
 await panel.getByText('fixture-c',{exact:true}).waitFor()
 assert.equal(await panel.getByText('Fixed Vendor · 160K',{exact:true}).count(),0,'protocol changes clear the previous supplier selection')
 await selectSource(panel,'fixture-c','Fixed Vendor · 128K')
 await panel.getByRole('button',{name:'刷新',exact:true}).click()
 await panel.getByText('fixture-e',{exact:true}).waitFor()
 assert.equal(await panel.getByText('Fixed Vendor · 128K',{exact:true}).count(),0,'refresh requires choosing from the new candidate snapshot')
 assert.equal(await dialog.getByRole('button',{name:'下一步',exact:true}).isDisabled(),false,'zero selected models remain valid even with ambiguous rows')
 for(const model of richModelNames)await setCheckbox(panel,model)
 assert.equal(await dialog.getByRole('button',{name:'下一步',exact:true}).isDisabled(),true)
 await selectSource(panel,'fixture-c','Fixed Vendor · 128K')
 const selectedRich=chosenItems(previews.at(-1).items)
 assert.equal(previews.at(-1).format,'responses')
 assert.deepEqual(selectedRich,richItems('responses'))
 assert.notDeepEqual(selectedRich,chosenItems(chatPreview.items),'protocol changes must refetch different wire definitions')
 await smallScreen(dialog,['刷新','手动添加','取消','上一步','下一步'],'/tmp/provider-create-models.png')
 assertDraftOnly()
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'确认添加')
 assert.equal(await wizardNode.evaluate(el=>el.isConnected),true,'all four steps retain the original dialog DOM instance')
 assert.equal((await dialog.innerText()).includes('fixture-client-key'),false,'review never reveals the draft API key')
 await smallScreen(dialog,['取消','上一步','确认添加'],'/tmp/provider-create-review.png')
 assertDraftOnly()
 await dialog.getByRole('button',{name:'上一步',exact:true}).click()
 await currentStep(dialog,'选择模型')
 assert.equal(await panel.getByRole('checkbox',{name:'fixture-c',exact:true}).isChecked(),true,'returning from review retains the selected model')
 for(const model of richModelNames)assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),true,'returning from review retains every rich model')
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 failCreate=1
 await dialog.getByRole('button',{name:'确认添加',exact:true}).click()
 await dialog.getByRole('alert').filter({hasText:'fixture create unavailable'}).waitFor()
 assert.equal(providers.length,providerCountBeforeDrafts,'failed final save creates no provider')
 assert.equal(await dialog.isVisible(),true,'save failure preserves the same wizard')
 await dialog.getByRole('button',{name:'上一步',exact:true}).click()
 assert.equal(await panel.getByRole('checkbox',{name:'fixture-c',exact:true}).isChecked(),true,'save failure preserves model choices')
 for(const model of richModelNames)assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),true,'failed atomic creation retains every rich model')
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 holdCreate=true
 await dialog.getByRole('button',{name:'确认添加',exact:true}).click();await createStarted
 await importGuards(dialog,'取消')
 await releaseCreate();releaseCreate=null
 await dialog.getByRole('button',{name:'重试刷新',exact:true}).waitFor()
 const acknowledgedBack=dialog.getByRole('button',{name:'上一步',exact:true})
 assert.ok(await acknowledgedBack.count()===0||await acknowledgedBack.isDisabled(),'an acknowledged save cannot return to editing')
 assert.equal(await dialog.isVisible(),true,'ACK with failed cache refresh retains the same confirmation dialog')
 const saved=createRequests().at(-1).body
 assert.deepEqual({...saved,request_id:'UUID'},{name:'Fixture New',provider_type:'openai',base_url:'https://new-fixture.invalid/v1',api_key:'fixture-client-key',models:{api_format:'responses',items:selectedRich},request_id:'UUID'},'atomic creation exactly preserves the selected preview payload, including all rich definitions')
 assert.equal(providers.length,providerCountBeforeDrafts+1)
 assert.equal(models.filter(model=>model.provider_id==='new').length,3,'the final request creates provider and all selected models together')
 const writesAfterACK=createRequests().length
 await dialog.getByRole('button',{name:'重试刷新',exact:true}).click()
 await dialog.waitFor({state:'hidden'})
 assert.equal(createRequests().length,writesAfterACK,'ACK refresh retry never repeats create-with-models')
 assert.equal(importRequests().length,importsBeforeDrafts,'new-provider creation never uses the existing-provider import endpoint')
 await releaseProviderRead();releaseProviderRead=null
 await nextFrame()
 assert.equal(await page.getByRole('button',{name:/Fixture New/}).count(),1,'a late pre-create provider snapshot cannot erase the saved provider')
 assert.equal(await page.getByRole('button',{name:'编辑模型 fixture-c',exact:true}).count(),1,'model cache refresh includes the atomically created model')
 await verifyRichEditors(selectedRich,'new')
 // Existing-provider discovery must recover the same rich payload and enforce the same unavailable guard.
 await page.getByRole('button',{name:/Fixture Other/}).click()
 catalogUnavailable=true
 await page.getByRole('button',{name:'获取模型',exact:true}).click()
 panel=discoveryDialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByRole('alert').filter({hasText:unavailableMessage}).waitFor()
 await panel.getByLabel('API 格式').focus();await panel.getByLabel('API 格式').press('ArrowDown')
 await page.getByRole('option',{name:'Responses API',exact:true}).click()
 await panel.getByText('fixture-e',{exact:true}).waitFor()
 for(const model of ['other-only',...richModelNames]){
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isDisabled(),true)
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),false)
 }
 const richImport=panel.getByRole('button',{name:/添加所选/})
 assert.equal(await richImport.isDisabled(),true,'existing-provider import cannot submit models without configuration rules')
 assert.equal(await panel.getByRole('checkbox',{name:'全选当前结果',exact:true}).isDisabled(),true)
 assert.equal(await panel.getByRole('checkbox').count(),5,'there is no default-configuration acknowledgement')
 const importsBeforeRecovery=importRequests().length
 catalogUnavailable=false
 await panel.getByRole('button',{name:'重新获取配置规则',exact:true}).click()
 await panel.getByRole('alert').filter({hasText:unavailableMessage}).waitFor({state:'hidden'})
 for(const model of richModelNames){
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),false,'recovered models require a new explicit selection')
  assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isDisabled(),false)
 }
 assert.equal(await panel.getByRole('checkbox',{name:'other-only',exact:true}).isDisabled(),true,'an unmatched row remains unavailable for bulk import')
 assert.equal(await panel.getByRole('button',{name:'重新获取配置规则',exact:true}).count(),0,'unmatched rows do not expose a catalogue retry CTA')
 await panel.getByText('全选当前结果',{exact:true}).click()
 for(const model of richModelNames)assert.equal(await panel.getByRole('checkbox',{name:model,exact:true}).isChecked(),true)
 assert.equal(await panel.getByRole('checkbox',{name:'other-only',exact:true}).isChecked(),false,'select-all excludes unmatched models')
 assert.equal(importRequests().length,importsBeforeRecovery,'fetching configuration rules never imports models')
 assert.equal(await richImport.isDisabled(),true,'recovered ambiguous models still need a supplier choice')
 assert.equal(await panel.getByText('已匹配推荐配置',{exact:true}).count(),2,'matched recommendations have an explicit status label')
 await panel.getByText('未找到合适的配置规则，请手动配置',{exact:true}).waitFor()
 await panel.getByRole('status').filter({hasText:'请选择配置来源'}).waitFor()
 await page.mouse.move(10,10)
 await nextFrame()
 await page.screenshot({path:'/tmp/anywhere-model-source-status.png',fullPage:true,animations:'disabled'})
 await selectSource(panel,'fixture-c','Fixed Vendor · 128K')
 await panel.getByRole('button',{name:'添加所选（3）',exact:true}).click()
 await panel.getByRole('button',{name:'重试刷新',exact:true}).click()
 await discoveryDialog.waitFor({state:'hidden'})
 assert.deepEqual(importRequests().at(-1).body,{api_format:'responses',items:selectedRich},'existing-provider import preserves exactly the same rich payload as provider creation')
 await verifyRichEditors(selectedRich,'other')
 await page.getByRole('button',{name:/Fixture New/}).click()
 const importsAfterRichRecovery=importRequests().length
 // Unsupported discovery still permits a local manual draft, saved only from final confirmation.
 discoveryFails=true
 const beforeManualCreate=providers.length,manualWritesBefore=createRequests().length
 dialog=await openDraft('Fixture Manual')
 panel=dialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByRole('alert').waitFor()
 await panel.getByRole('button',{name:'手动添加',exact:true}).click()
 await panel.getByLabel('模型 ID',{exact:true}).fill('manual-draft')
 await panel.getByLabel('上下文窗口',{exact:true}).fill('96K')
 assert.equal(await panel.getByRole('button',{name:'添加模型',exact:true}).count(),0,'manual draft has no persistence action')
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'确认添加')
 await dialog.getByRole('button',{name:'上一步',exact:true}).click()
 assert.equal(await panel.getByLabel('模型 ID',{exact:true}).inputValue(),'manual-draft')
 assert.equal(await panel.getByLabel('上下文窗口',{exact:true}).inputValue(),'96K')
 assert.equal(providers.length,beforeManualCreate)
 assert.equal(createRequests().length,manualWritesBefore)
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await dialog.getByRole('button',{name:'确认添加',exact:true}).click()
 await dialog.waitFor({state:'hidden'})
 assert.deepEqual(createRequests().at(-1).body.models,{api_format:'chat',items:[{model:'manual-draft',context_size:96000,definition}]})
 assert.equal(providers.length,beforeManualCreate+1)
 discoveryFails=false
 // An empty model selection may create only the provider, after explicit final confirmation.
 const beforeEmptyCreate=providers.length,emptyWritesBefore=createRequests().length
 dialog=await openDraft('Fixture Empty')
 panel=dialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByText('fixture-c',{exact:true}).waitFor()
 await dialog.getByRole('button',{name:'下一步',exact:true}).click()
 await currentStep(dialog,'确认添加')
 assert.equal(providers.length,beforeEmptyCreate)
 assert.equal(createRequests().length,emptyWritesBefore)
 await dialog.getByRole('button',{name:'确认添加',exact:true}).click()
 await dialog.waitFor({state:'hidden'})
 assert.deepEqual(createRequests().at(-1).body.models,{api_format:'chat',items:[]})
 assert.equal(providers.length,beforeEmptyCreate+1)
 assert.equal(models.filter(model=>model.provider_id==='new-3').length,0)
 assert.equal(importRequests().length,importsAfterRichRecovery)
 // Existing-provider discovery remains isolated when a dismissed request resolves late.
 await page.getByRole('button',{name:/Fixture Provider/}).click()
 await page.getByRole('button',{name:'获取模型',exact:true}).click()
 panel=discoveryDialog.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByText('already',{exact:true}).waitFor()
 holdP=true;held=new Promise(resolve=>heldResolve=resolve)
 await panel.getByRole('button',{name:'刷新',exact:true}).click();await held
 await discoveryDialog.getByRole('button',{name:'取消',exact:true}).click()
 await discoveryDialog.waitFor({state:'hidden'})
 await page.getByRole('button',{name:/Fixture Other/}).click()
 await page.getByRole('button',{name:'获取模型',exact:true}).click()
 panel=page.getByRole('region',{name:'从端点添加模型',exact:true})
 await panel.getByText('other-only',{exact:true}).waitFor()
 await releaseHeld();releaseHeld=null
 await page.evaluate(()=>new Promise(requestAnimationFrame))
 assert.equal(await panel.getByRole('checkbox',{name:'already',exact:true}).count(),0,'late results from the previous provider stay isolated')
 assert.equal(await panel.getByRole('checkbox',{name:'other-only',exact:true}).count(),1)
 emptyList=true
 await panel.getByRole('button',{name:'刷新',exact:true}).click()
 await panel.getByText('端点没有返回模型。',{exact:true}).waitFor()
 assert.equal(await panel.getByRole('button',{name:'手动添加',exact:true}).isDisabled(),false)
 assert.ok(requests.every(req=>!req.url.includes('fixture-client-key')),'draft API keys are sent only in POST bodies, never URLs')
 assert.equal(requests.filter(req=>req.path==='/api/providers/create'||req.path==='/api/providers/update').length,0)
 assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[])
 console.log('PASS endpoint model discovery: existing dialog/import/receipt/guards, preview-only drafts, choose models before final confirmation, atomic create-with-models, save failure retention, ACK-only refresh retry, cancellation/empty/manual drafts, mobile light/dark geometry and focus borders, stale-response isolation')
}finally{if(releaseImport)releaseImport();if(releaseInitialModels)await releaseInitialModels().catch(()=>{});if(releaseProviderRead)await releaseProviderRead().catch(()=>{});if(releaseCreate)await releaseCreate().catch(()=>{});if(releaseHeld)await releaseHeld().catch(()=>{});await browser.close()}
