import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || '/tmp/anywhere-browser/node_modules/playwright');
const origin=process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser=await chromium.launch({headless:true});
try {
 const page=await browser.newPage({viewport:{width:1000,height:800},locale:'zh-CN'});
 const requests=[],errors=[],pendingDetails=new Map(),fileRequests=[];
 let treeRevision=0;
 const resourceLocation={deviceId:'resource-store',path:'/actual/catalog/review'};
 page.setDefaultTimeout(12000);
 const deferDetails=device=>{let release;const promise=new Promise(resolve=>{release=resolve;});pendingDetails.set(device,{promise,release});};
 let releaseA;
 const delayedA=new Promise(resolve=>{releaseA=resolve;});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route(`${origin}/skill-device-fixture`,route=>route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}));
 await page.route('**/api/**',async route=>{
   const url=new URL(route.request().url());if(!url.pathname.startsWith('/api/'))return route.continue();
   if(url.pathname==='/api/skills/project') {
     const device=url.searchParams.get('device_id'),path=url.searchParams.get('path');requests.push({device,path});
     if(device==='remote-a')await delayedA;
     if(pendingDetails.has(device))await pendingDetails.get(device).promise;
     if(device==='details-failure')return route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({detail:'fixture lookup failed'})});
     return route.fulfill({contentType:'application/json',body:JSON.stringify({items:[
       {name:`skill-${device}`,description:`from ${device}`,scope:'project'},
       {name:'review',description:`Review description from ${device}`,scope:device==='remote-b'?'global':'project',location:resourceLocation,editable:false},
       {name:'global-writable',description:'Global source with write permission',scope:'global',location:{deviceId:'global-resource-store',path:'/actual/global/global-writable'},editable:true},
       {name:'no-location',description:'No directory configured',scope:'global',editable:false},
       {name:'blank',description:'   ',scope:'global'},
     ]})});
   }
   if(url.pathname.startsWith('/api/files/')){
     const body=route.request().method()==='GET'?{}:route.request().postDataJSON();
     fileRequests.push({endpoint:url.pathname,...body});
     const entries=path=>path.endsWith('/notes')?[{name:'guide.md',type:'file'}]:[
       {name:'SKILL.md',type:'file'},{name:'notes',type:'directory'},...(treeRevision?[{name:'added-after-open.md',type:'file'}]:[]),
     ];
     if(url.pathname==='/api/files/list')return route.fulfill({contentType:'application/json',body:JSON.stringify({path:body.path,entries:entries(body.path)})});
     if(url.pathname==='/api/files/batch-list')return route.fulfill({contentType:'application/json',body:JSON.stringify({results:body.paths.map(path=>({path,entries:entries(path)}))})});
     if(url.pathname==='/api/files/stat')return route.fulfill({contentType:'application/json',body:JSON.stringify({type:'file',size:80})});
     if(url.pathname==='/api/files/read'||url.pathname==='/api/files/get')return route.fulfill({contentType:'text/plain',body:'# Resource fixture\n\nActual SKILL.md from the service-provided directory.'});
     return route.fulfill({status:501,contentType:'application/json',body:JSON.stringify({error:'unexpected file mutation'})});
   }
   return route.fulfill({contentType:'application/json',body:JSON.stringify({items:[]})});
 });
 await page.goto(`${origin}/skill-device-fixture`);
 await page.evaluate(async()=>{
   await import('/src/styles/tokens.css');await import('/src/styles/common.css');await import('/src/styles/theme/light.css');await import('/node_modules/element-plus/dist/index.css');
   const {createApp,h,ref,computed,provide}=await import('/node_modules/.vite/deps/vue.js');const {default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
   const {default:ChatInput}=await import('/src/components/chat/ChatInput.vue');
   const {default:MarkdownRenderer}=await import('/src/components/chat/MarkdownRenderer.vue');
   const {REFERENCE_CONTEXT_KEY}=await import('/src/composables/referenceContext.ts');
   const storeSource=await(await fetch('/src/stores/app.ts')).text();
   const {createPinia}=await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
   const pinia=createPinia(),sends=ref(0);
   const device=ref('remote-a'),text=ref(''),markdown=ref('@skill[review] @cmd[compact]');
   const app=createApp({setup(){
     provide(REFERENCE_CONTEXT_KEY,computed(()=>({deviceId:device.value,workspace:'/same/project'})));
     return()=>h('div',{style:'width:700px;padding:240px 30px 0'},[
       h('div',{id:'composer'},h(ChatInput,{modelText:text.value,'onUpdate:modelText':value=>text.value=value,onSend:()=>sends.value++,
         currentWorkspace:'/same/project',currentDeviceId:device.value,showCommands:false,showPermissionSelect:false,showModelSelect:false,showThinkingSelect:false})),
       h('div',{id:'markdown',style:'margin-top:24px'},h(MarkdownRenderer,{content:markdown.value,smooth:false})),
     ]);
   }});
   app.use(pinia);app.use(ElementPlus);app.use((await import('/src/i18n/index.ts')).i18n);app.mount('#root');window.skillFixture={app,device,text,markdown,pinia,sends};
 });
 await page.locator('.cm-content').click();await page.keyboard.type('/');
 await page.waitForTimeout(100);
 assert.equal(requests[0]?.device,'remote-a');
 await page.evaluate(()=>window.skillFixture.device.value='remote-b');
 await page.getByRole('option',{name:'/skill skill-remote-b',exact:false}).waitFor();
 assert.equal(await page.getByRole('option',{name:'/skill skill-remote-a',exact:false}).count(),0);
 releaseA();await page.waitForTimeout(100);
 assert.equal(await page.getByRole('option',{name:'/skill skill-remote-a',exact:false}).count(),0);
 await page.evaluate(()=>window.skillFixture.device.value='local');
 await page.getByRole('option',{name:'/skill skill-local',exact:false}).waitFor();
 assert.equal(await page.getByRole('option',{name:'/skill skill-remote-b',exact:false}).count(),0);
 assert.deepEqual(requests.map(item=>item.device),['remote-a','remote-b','local']);
 assert.ok(requests.every(item=>item.path==='/same/project'));
 const option=page.getByRole('option',{name:'/skill skill-local',exact:false});
 const iconBox=await option.locator('.slash-item-glyph svg').boundingBox();
 const labelBox=await option.locator('.slash-item-label').boundingBox();
 assert.ok(iconBox && labelBox);
 assert.ok(Math.abs(iconBox.y+iconBox.height/2-labelBox.y-labelBox.height/2)<2,'skill icon and label align vertically');
 assert.equal(iconBox.width,18);assert.equal(iconBox.height,18);
 await page.keyboard.press('Escape');
 const syntax='@skill[review] @element[button #submit] @content[local:/tmp/a.ts:L2:C1-L4:C3] @cmd[compact]';
 await page.evaluate(value=>{window.skillFixture.text.value=value;},syntax);
 await page.locator('.cm-chip--content').waitFor();
 const styles=await page.locator('.cm-chip').evaluateAll(chips=>chips.map(chip=>{
   const s=getComputedStyle(chip),body=getComputedStyle(chip.closest('.cm-content'));
   return {font:s.fontSize,bodyFont:body.fontSize,weight:s.fontWeight,border:s.borderTopWidth,bg:s.backgroundColor,color:s.color};
 }));
 assert.equal(styles.length,4);
 for(const style of styles){assert.equal(style.font,style.bodyFont);assert.equal(style.weight,'400');assert.equal(style.border,'0px');assert.equal(style.bg,'rgba(0, 0, 0, 0)');}
 assert.equal(new Set(styles.map(style=>style.color)).size,4,'reference types have distinct text colors');
 for(const literal of ['`@skill[literal]`','```text\n@skill[fenced]\n```','    @skill[indented]']){
   await page.evaluate(value=>{window.skillFixture.text.value=value;},literal);
   await page.waitForFunction(()=>document.querySelector('.cm-content')?.textContent?.includes('@skill['));
   assert.equal(await page.locator('.cm-chip').count(),0,'Markdown code examples remain editable literal text');
 }
 await page.evaluate(()=>{window.skillFixture.text.value='[a.ts](file://local/tmp/a.ts) @skill[review]';});
 await page.locator('.cm-chip--file').waitFor();assert.equal(await page.locator('.cm-chip--skill').count(),1);
 // Hover details begin after the original request-order assertions so catalog coverage stays intact.
 const tooltip=page.locator('.element-descriptor-popover');
 const editorSkill=page.locator('#composer .cm-chip--skill');
 const markdownSkill=()=>page.locator('#markdown .user-skill-chip').filter({hasText:'review'});
 const leave=async()=>{await page.mouse.move(950,50);await tooltip.waitFor({state:'hidden'});};
 const detail=async title=>{
   await tooltip.waitFor({state:'visible'});
   await page.waitForFunction(value=>document.querySelector('.element-descriptor-popover .edp-title')?.textContent===value,title);
   assert.equal(await tooltip.locator('.edp-chip-body').count(),0,'skill hover stays a concise scope hint');
   assert.equal((await tooltip.innerText()).includes('Review description'),false);
 };
 const changeDevice=async device=>{await page.evaluate(value=>{window.skillFixture.device.value=value;},device);};
 const waitRequest=async device=>{
   await page.waitForRequest(request=>{const url=new URL(request.url());return url.pathname==='/api/skills/project'&&url.searchParams.get('device_id')===device;});
 };
 // Wait for cache publication, not a fixed sleep, before checking a delayed response cannot change the popup.
 const releaseDetails=async device=>{
   pendingDetails.get(device).release();
   await page.waitForFunction(async value=>{
     const {skillCandidatesCache}=await import('/src/caches/resources.ts');
     return skillCandidatesCache('/same/project',value).items.value.some(item=>item.name==='review');
   },device);
 };
 const originalRequestCount=requests.length;
 await editorSkill.hover();await detail('项目技能');await leave();
 await markdownSkill().hover();await detail('项目技能');await leave();
 assert.equal(requests.length,originalRequestCount,'editor and Markdown reuse the slash catalog cache');
 await changeDevice('remote-b');
 await editorSkill.hover();await detail('全局技能');await leave();
 await markdownSkill().hover();await detail('全局技能');
 assert.equal(requests.length,originalRequestCount,'device switch reuses its separate catalog snapshot');await leave();

 // Missing entries and descriptions never expand the concise hover hint.
 await page.evaluate(()=>{window.skillFixture.text.value='@skill[missing]';window.skillFixture.markdown.value='@skill[missing]';});
 await editorSkill.hover();await detail('技能引用');await leave();
 await page.locator('#markdown').getByText('missing',{exact:true}).hover();await detail('技能引用');await leave();
 await page.evaluate(()=>{window.skillFixture.text.value='@skill[blank]';window.skillFixture.markdown.value='@skill[blank]';});
 await editorSkill.hover();await detail('全局技能');await leave();
 await page.locator('#markdown').getByText('blank',{exact:true}).hover();await detail('全局技能');await leave();
 await page.evaluate(()=>{window.skillFixture.text.value='@skill[review]';window.skillFixture.markdown.value='@skill[review] @cmd[compact]';});

 const beforeUnknown=requests.length;
 await changeDevice('');
 await editorSkill.hover();await detail('技能引用');await leave();
 await markdownSkill().hover();await detail('技能引用');await leave();
 assert.equal(requests.length,beforeUnknown,'unknown device never falls back to a local catalog request');
 await page.evaluate(async()=>{
   const {createApp,h}=await import('/node_modules/.vite/deps/vue.js');
   const {default:MarkdownRenderer}=await import('/src/components/chat/MarkdownRenderer.vue');
   const host=document.createElement('div');host.id='unscoped-markdown';host.style='position:fixed;left:30px;top:600px;padding:20px';document.body.append(host);
   const app=createApp({render:()=>h(MarkdownRenderer,{content:'@skill[review]',smooth:false})});
   app.use(window.skillFixture.pinia);app.use((await import('/src/i18n/index.ts')).i18n);app.mount(host);window.skillFixture.unscopedApp=app;
 });
 await page.locator('#unscoped-markdown').getByText('review',{exact:true}).hover();
 await detail('技能引用');await leave();
 assert.equal(requests.length,beforeUnknown,'missing Markdown provider never requests local skills');

 deferDetails('details-loaded');await changeDevice('details-loaded');
 let requested=waitRequest('details-loaded');await editorSkill.hover();await requested;
 await detail('技能引用');await releaseDetails('details-loaded');await detail('项目技能');await leave();
 const afterLoaded=requests.length;
 await markdownSkill().hover();await detail('项目技能');await leave();
 assert.equal(requests.length,afterLoaded,'Markdown reuses the catalog loaded by editor hover');

 deferDetails('details-dismissed');await changeDevice('details-dismissed');
 requested=waitRequest('details-dismissed');await editorSkill.hover();await requested;await detail('技能引用');await leave();
 await releaseDetails('details-dismissed');assert.equal(await tooltip.isVisible(),false,'late response does not reopen a dismissed popover');

 deferDetails('details-command');await changeDevice('details-command');
 requested=waitRequest('details-command');await markdownSkill().hover();await requested;await detail('技能引用');
 await page.locator('#markdown').getByText('压缩上下文',{exact:true}).hover();
 await tooltip.waitFor({state:'visible'});assert.equal(await tooltip.locator('.edp-title').innerText(),'压缩上下文');
 const commandDetail=await tooltip.innerText();await releaseDetails('details-command');
 assert.equal(await tooltip.innerText(),commandDetail,'late skill response cannot overwrite another reference popover');await leave();

 deferDetails('details-old-device');await changeDevice('details-old-device');
 requested=waitRequest('details-old-device');await markdownSkill().hover();await requested;await detail('技能引用');
 await changeDevice('remote-b');await tooltip.waitFor({state:'hidden'});
 await editorSkill.hover();await detail('全局技能');
 await releaseDetails('details-old-device');await detail('全局技能');await leave();

 await changeDevice('details-failure');
 requested=waitRequest('details-failure');await editorSkill.hover();await requested;
 await detail('技能引用');await leave();
 assert.ok(requests.every(item=>item.device&&item.path==='/same/project'),'all detail requests carry their explicit device and workspace');
 // Click and keyboard activation use the same read-only resource dialog on every surface.
 await page.clock.install();
 await changeDevice('local');
 const setSkill=async name=>{
   await page.evaluate(value=>{window.skillFixture.text.value=`@skill[${value}]`;window.skillFixture.markdown.value=`@skill[${value}]`;},name);
   await page.locator('#composer .cm-chip--skill').getByText(name,{exact:true}).waitFor();
   await page.locator('#markdown').getByText(name,{exact:true}).waitFor();
 };
 const dialog=()=>page.getByRole('dialog');
 const preview=async(name,location)=>{
   await page.getByRole('dialog',{name,exact:true}).waitFor();
   assert.equal(await page.getByRole('dialog').count(),1,'every opener uses one accessible resource dialog');
   await dialog().locator('.resource-preview-location').getByText(location.deviceId,{exact:true}).waitFor();
   await dialog().getByText('Actual SKILL.md from the service-provided directory.',{exact:true}).waitFor();
   assert.equal(await dialog().locator('.file-browser-panel').count(),1,'shared dialog directly mounts the file browser');
   assert.equal(await dialog().getByRole('button',{name:'编辑',exact:true}).count(),0,'all skill previews hide edit even when the service says editable');
   assert.equal(await dialog().locator('.cm-content[contenteditable="true"]').count(),0,'skill resources never mount a writable editor');
   assert.ok(fileRequests.some(item=>item.endpoint==='/api/files/list'&&item.deviceId===location.deviceId&&item.path===location.path),'tree opens service-provided device and directory');
   assert.ok(fileRequests.some(item=>item.endpoint==='/api/files/read'&&item.location?.deviceId===location.deviceId&&item.location?.path===`${location.path}/SKILL.md`),'initial file read uses actual resource location');
 };
 const closePreview=async()=>{await dialog().locator('.el-dialog__headerbtn').click();await dialog().waitFor({state:'hidden'});};
 await setSkill('review');
 for(const opener of [editorSkill,markdownSkill()]){
   assert.equal(await opener.getAttribute('role'),'button');
   assert.equal(await opener.getAttribute('tabindex'),'0');
   assert.equal(await opener.getAttribute('aria-haspopup'),'dialog');
   await opener.click();await preview('review',resourceLocation);
   await dialog().getByText('Review description from local',{exact:true}).waitFor();await closePreview();
 }
 for(const opener of [editorSkill,markdownSkill()]){
   for(const key of ['Enter','Space']){
     await opener.focus();await opener.press(key);await preview('review',resourceLocation);await closePreview();
     assert.equal(await page.evaluate(()=>window.skillFixture.sends.value),0,`${key} activation must not send the composer`);
     assert.equal(await page.evaluate(()=>window.skillFixture.text.value),'@skill[review]','activation preserves the draft');
   }
 }
 await setSkill('global-writable');
 await editorSkill.click();await preview('global-writable',{deviceId:'global-resource-store',path:'/actual/global/global-writable'});await closePreview();
 await page.locator('#markdown').getByText('global-writable',{exact:true}).click();
 await preview('global-writable',{deviceId:'global-resource-store',path:'/actual/global/global-writable'});await closePreview();

 // Missing skills and directories report a toast without opening an empty dialog or reading files.
 await setSkill('no-location');const beforeNoLocation=fileRequests.length;
 await editorSkill.click();await page.locator('.el-message').getByText(/未配置技能目录/).waitFor();
 assert.equal(await dialog().count(),0,'missing location does not open an empty resource dialog');
 assert.equal(fileRequests.length,beforeNoLocation,'missing location never guesses a resource directory');
 await setSkill('missing-resource');const beforeMissing=fileRequests.length;
 await page.locator('#markdown').getByText('missing-resource',{exact:true}).click();
 await page.locator('.el-message').getByText('当前工作目录中未找到此技能',{exact:true}).waitFor();
 assert.equal(await dialog().count(),0,'missing resource only reports a toast');
 assert.equal(fileRequests.length,beforeMissing,'missing skill never reads any file');

 // The settings entry reuses this dialog and FileBrowserPanel, including the live directory tree.
 await page.evaluate(async location=>{
   const {createApp,h}=await import('/node_modules/.vite/deps/vue.js');
   const {default:SkillsSettings}=await import('/src/components/settings/SkillsSettings.vue');
   const settingsSource=await(await fetch('/src/components/settings/SkillsSettings.vue')).text();
   const cacheUrl=[...settingsSource.matchAll(/from\s+["']([^"']+)["']/g)].map(match=>match[1]).find(url=>url.includes('/caches/resources'));
   const {skillsCache}=await import(cacheUrl);
   skillsCache.set([{name:'review',description:'Settings resource description',source:'builtin',state_key:'fixture-review',enabled:true,editable:true,location}]);
   const host=document.createElement('div');host.id='skills-settings';document.body.append(host);
   const app=createApp({render:()=>h(SkillsSettings)});app.use(window.skillFixture.pinia);
   app.use((await import('/node_modules/.vite/deps/element-plus.js')).default);app.use((await import('/src/i18n/index.ts')).i18n);app.mount(host);window.skillFixture.settingsApp=app;
 },resourceLocation);
 await page.locator('#skills-settings .resource-open').click();await preview('review',resourceLocation);
 const tree=dialog().locator('.wp-tree');
 await tree.getByText('notes',{exact:true}).click();await tree.getByText('guide.md',{exact:true}).waitFor();
 await tree.getByText('SKILL.md',{exact:true}).click();
 await tree.locator('.wp-node.selected').getByText('SKILL.md',{exact:true}).waitFor();
 treeRevision++;
 // useFileTree's confirmed TREE_POLL_MS is 4000; advance one interval deterministically.
 await page.clock.runFor(4500);await tree.getByText('added-after-open.md',{exact:true}).waitFor();
 await tree.getByText('guide.md',{exact:true}).waitFor();
 await tree.locator('.wp-node.selected').getByText('SKILL.md',{exact:true}).waitFor();
 await dialog().getByText('Actual SKILL.md from the service-provided directory.',{exact:true}).waitFor();
 await closePreview();const pollsAfterClose=fileRequests.filter(item=>item.endpoint==='/api/files/batch-list').length;
 await page.clock.runFor(8500);
 assert.equal(fileRequests.filter(item=>item.endpoint==='/api/files/batch-list').length,pollsAfterClose,'closing the resource dialog stops tree polling');
 assert.ok(fileRequests.every(item=>['/api/files/list','/api/files/batch-list','/api/files/read','/api/files/get','/api/files/stat'].includes(item.endpoint)),`read-only previews never write resources: ${JSON.stringify([...new Set(fileRequests.map(item=>item.endpoint))])}`);
 assert.deepEqual(errors,[]);await page.evaluate(()=>{window.skillFixture.settingsApp.unmount();window.skillFixture.unscopedApp.unmount();window.skillFixture.app.unmount();});
 console.log('PASS device-scoped concise skill hover, shared read-only resource dialogs, keyboard activation, missing-resource toasts and live tree lifecycle');
} finally {await browser.close();}
