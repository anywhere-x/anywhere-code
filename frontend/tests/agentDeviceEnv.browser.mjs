import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || '/tmp/anywhere-browser/node_modules/playwright');
const origin=process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser=await chromium.launch({headless:true});
const writes=[],errors=[];let failSave=false,holdLoad=false,releaseLoad,ownerLabel='shared';
async function captureLayout(page, root, scope, state) {
 for (const theme of ['light','dark']) {
  await page.evaluate(theme=>document.documentElement.classList.toggle('dark',theme==='dark'),theme);
  await page.screenshot({path:`/tmp/agent-environment-${scope}-${theme}-${state}.png`,fullPage:true});
  const overflow=await root.evaluate(element=>element.scrollWidth>element.clientWidth+1);
  assert.equal(overflow,false,`${scope} ${theme} ${state} has no horizontal overflow`);
  assert.equal(await root.getByRole('button',{name:'添加变量',exact:true}).filter({visible:true}).count(),1,'one visible add action');
  assert.equal(await root.getByRole('button',{name:'保存',exact:true}).filter({visible:true}).count(),1,'one visible save action');
 }
 await page.evaluate(()=>document.documentElement.classList.remove('dark'));
}
try {
 const page=await browser.newPage({viewport:{width:1100,height:850},locale:'zh-CN'});
 page.on('pageerror',e=>errors.push(e.message));
 await page.route(`${origin}/agent-env-fixture`,r=>r.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}));
 await page.route('**/api/settings/device-env',async route=>{
   if(route.request().method()==='GET'){
     if(holdLoad)await new Promise(resolve=>{releaseLoad=resolve;});
     return route.fulfill({contentType:'application/json',body:JSON.stringify({public_env:{COMMON:{secret:false,value:ownerLabel},TOKEN:{secret:true,has_value:true}},devices:[{device_id:'local',env:{MODE:{secret:false,value:'device'},KEY:{secret:true,has_value:true}}}]})});
   }
   writes.push(route.request().postDataJSON());
   return route.fulfill({status:failSave?400:200,contentType:'application/json',body:JSON.stringify(failSave?{error:'save rejected',code:'INVALID_ARGUMENT'}:{public_env:{},devices:[]})});
 });
 await page.goto(`${origin}/agent-env-fixture`);
 await page.evaluate(async()=>{
     await import('/src/styles/tokens.css');await import('/src/styles/common.css');await import('/src/styles/theme/light.css');await import('/src/styles/theme/dark.css');await import('/node_modules/element-plus/dist/index.css');
   const {createApp,h,ref}=await import('/node_modules/.vite/deps/vue.js');const {default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
   const {default:Dialog}=await import('/src/components/settings/AgentEnvironmentDialog.vue');
   const owner=await import('/src/utils/userScope.ts');owner.adoptUserScope('settings-owner');
   const open=ref(true),scope=ref('public'),deviceId=ref('local');
   const app=createApp({setup(){return()=>h(Dialog,{modelValue:open.value,'onUpdate:modelValue':v=>open.value=v,scope:scope.value,deviceId:deviceId.value,deviceName:'本机'});}});
   app.use(ElementPlus);app.use((await import('/src/i18n/index.ts')).i18n);app.mount('#root');window.envFixture={app,open,scope,deviceId,owner};
 });
 const dialog=page.getByRole('dialog');const name=n=>dialog.getByRole('textbox',{name:`第 ${n} 个变量名`,exact:true});const value=n=>dialog.getByRole('textbox',{name:`第 ${n} 个变量值`,exact:true});
 const save=()=>dialog.getByRole('button',{name:'保存',exact:true}).click();
 const reopen=async(scope='public')=>{await page.evaluate(scope=>{window.envFixture.scope.value=scope;window.envFixture.open.value=true;},scope);await name(1).waitFor();};
 await name(1).waitFor();await dialog.getByText(/智能体也无法从设置读取.*自动脱敏/).waitFor();await captureLayout(page,dialog,'public','filled');assert.equal(await name(1).inputValue(),'COMMON');assert.equal(await value(2).inputValue(),'');assert.ok(await value(2).isDisabled());
 await value(1).fill('updated shared');await save();await dialog.waitFor({state:'hidden'});
 assert.deepEqual(writes.at(-1),{scope:'public',env:{COMMON:'updated shared',TOKEN:{keep:true}}});
 await reopen('device');assert.equal(await name(1).inputValue(),'MODE');assert.ok(await dialog.getByText(/公共变量：COMMON, TOKEN/).count());
 await dialog.getByRole('button',{name:'修改',exact:true}).click();await value(2).fill('');await save();await dialog.waitFor({state:'hidden'});
 assert.deepEqual(writes.at(-1),{scope:'device',device_id:'local',env:{MODE:'device',KEY:{secret:true,value:''}}});
 await reopen('device');failSave=true;await value(1).fill('retry value');await save();await dialog.getByRole('alert').filter({hasText:'save rejected'}).waitFor();assert.equal(await value(1).inputValue(),'retry value');
 failSave=false;await dialog.getByRole('button',{name:'删除第 2 个变量',exact:true}).click();await dialog.getByRole('button',{name:'删除第 1 个变量',exact:true}).click();await captureLayout(page,dialog,'device','empty');await save();await dialog.waitFor({state:'hidden'});assert.deepEqual(writes.at(-1),{scope:'device',device_id:'local',env:{}});
 await reopen();await value(1).fill('unsaved');await dialog.getByRole('button',{name:'取消',exact:true}).click();await reopen();assert.equal(await value(1).inputValue(),'shared');
 await page.evaluate(()=>window.envFixture.owner.adoptUserScope('different-owner'));await dialog.waitFor({state:'hidden'});
 holdLoad=true;await page.evaluate(()=>window.envFixture.open.value=true);await page.waitForTimeout(100);await page.evaluate(()=>window.envFixture.owner.adoptUserScope('another-owner'));releaseLoad?.();await dialog.waitFor({state:'hidden'});holdLoad=false;
 assert.deepEqual(errors,[]);
 // Mount the real settings panel: both the shared entry and managed built-in device override must be reachable.
 await page.route('**/api/devices',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({items:[{id:'builtin:local',device_id:'local',name:'本机',type:'local',enabled:true,managed_by:'builtin',config:{root_path:'/tmp'},directory_permissions:{write:[],deny:[]}}],default_device_id:'local'})}));
 await page.route('**/api/devices/status',route=>route.fulfill({contentType:'application/json',body:'{"devices":[],"engine_reachable":false}'}));
 await page.evaluate(async()=>{
   const {createApp,h}=await import('/node_modules/.vite/deps/vue.js');
   const {default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
   const source=await(await fetch('/src/stores/app.ts')).text();
   const {createPinia}=await import(source.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
   const {default:Settings}=await import('/src/components/settings/DevicesSettings.vue');
   window.envFixture.app.unmount();
   document.querySelector('#root').innerHTML='';
   const {useAppStore}=await import('/src/stores/app.ts');
   const app=createApp({render:()=>h(Settings)});const pinia=createPinia();app.use(pinia);app.use(ElementPlus);app.use((await import('/src/i18n/index.ts')).i18n);app.mount('#root');window.envFixture.store=useAppStore(pinia);await useAppStore(pinia).loadManagedDevices();
 });
 assert.equal(await page.getByRole('button',{name:'管理公共变量',exact:true}).count(),0);
 await page.getByRole('button',{name:'本机：更多操作',exact:true}).click();
 await page.getByRole('menuitem',{name:'编辑设备',exact:true}).click();
 const editor=page.getByRole('dialog',{name:'编辑设备',exact:true});
 await editor.getByRole('tab',{name:'基本信息',exact:true}).waitFor();
 assert.equal(await editor.getByRole('textbox').first().isDisabled(),true);
 assert.equal(await editor.getByRole('button',{name:'保存更改',exact:true}).count(),0);
 await editor.getByRole('tab',{name:'权限路径',exact:true}).click();
 await editor.getByRole('button',{name:'保存目录权限',exact:true}).waitFor();
 await editor.getByRole('tab',{name:'环境变量',exact:true}).click();
 assert.equal(await page.getByRole('dialog').count(),1,'environment is inline in the device editor');
 assert.equal(await name(1).inputValue(),'MODE');
 await page.setViewportSize({width:760,height:850});
 assert.equal(await editor.getByRole('button',{name:'取消',exact:true}).count(),1,'device editor has one cancel action');
 assert.equal(await editor.getByRole('button',{name:'重置',exact:true}).count(),0,'device editor does not render a second child footer');
 await editor.getByText(/智能体也无法从设置读取.*自动脱敏/).waitFor();
 await captureLayout(page,editor,'device','filled');
 const rowBounds=await name(1).boundingBox();const editorBounds=await editor.boundingBox();
 assert.ok(rowBounds.x>=editorBounds.x&&rowBounds.x+rowBounds.width<=editorBounds.x+editorBounds.width,'variable fields stay inside narrow device editor');
 await value(1).fill('tab draft');
 await editor.getByRole('tab',{name:'基本信息',exact:true}).click();
 await editor.getByRole('tab',{name:'环境变量',exact:true}).click();
 assert.equal(await value(1).inputValue(),'tab draft','tab changes retain unsaved environment draft');
 await save();
 await page.getByText('环境变量已保存',{exact:true}).waitFor();
 assert.equal(await editor.isVisible(),true,'environment save does not close the editor');
 assert.equal(await value(1).inputValue(),'device','reload replaces secrets/drafts with sanitized values');
 assert.deepEqual(writes.at(-1),{scope:'device',device_id:'local',env:{MODE:'tab draft',KEY:{keep:true}}});
 await editor.getByRole('button',{name:'删除第 2 个变量',exact:true}).click();
 await editor.getByRole('button',{name:'删除第 1 个变量',exact:true}).click();
 await captureLayout(page,editor,'device-editor','empty');
 await editor.getByRole('button',{name:'取消',exact:true}).click();
 await editor.waitFor({state:'hidden'});
 let basicSave;
 await page.route('**/api/devices/update',route=>{basicSave=route.request().postDataJSON();return route.fulfill({contentType:'application/json',body:'{"updated":true}'});});
 await page.evaluate(()=>window.envFixture.store.managedDevices.push({id:'remote-row',device_id:'remote',name:'测试远程',type:'http',enabled:false,base_url:'https://device.example',headers_configured:true,config:{root_path:'D:\\Agent\\data'},directory_permissions:{write:[],deny:[]}}));
 await page.getByRole('button',{name:'测试远程：更多操作',exact:true}).click();
 await page.getByRole('menuitem',{name:'编辑设备',exact:true}).click();
 await editor.getByRole('button',{name:'高级设置',exact:true}).click();
 for (const [label, expected] of [['设备服务地址','https://device.example'],['数据根目录','D:\\Agent\\data']]) {
   const field=editor.getByLabel(label,{exact:true});
   assert.equal(await field.inputValue(),expected);
   assert.equal(await field.isEditable(),true,`${label} is editable for a user-owned HTTPS device`);
 }
 assert.equal(await editor.getByLabel('访问令牌',{exact:true}).inputValue(),'');
 await editor.getByRole('tab',{name:'权限路径',exact:true}).click();
 await editor.getByRole('button',{name:'保存目录权限',exact:true}).waitFor();
 await editor.getByRole('tab',{name:'环境变量',exact:true}).click();
 await editor.getByRole('button',{name:'保存',exact:true}).waitFor();
 await editor.getByRole('tab',{name:'基本信息',exact:true}).click();
 await editor.getByLabel('设备名称',{exact:true}).fill('修改后的设备');
 await editor.getByRole('button',{name:'保存更改',exact:true}).click();
 await editor.waitFor({state:'hidden'});
 assert.deepEqual(basicSave,{id:'remote-row',device_id:'remote',type:'http',name:'修改后的设备',description:'',enabled:false,
   base_url:'https://device.example',config:{root_path:'D:\\Agent\\data'}},'an unchanged HTTPS connection retains its saved credential');
 const mountPublic=async()=>page.evaluate(async()=>{
   window.envFixture.app.unmount();document.querySelector('#root').innerHTML='';
   const {createApp,h}=await import('/node_modules/.vite/deps/vue.js');
   const {default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
   const {default:Editor}=await import('/src/components/settings/AgentEnvironmentDialog.vue');
   const app=createApp({render:()=>h(Editor,{modelValue:true,inline:true,scope:'public'})});
   app.use(ElementPlus);app.use((await import('/src/i18n/index.ts')).i18n);app.mount('#root');window.envFixture.app=app;
 });
 await mountPublic();
 const publicInput=page.getByRole('textbox',{name:'第 1 个变量值',exact:true});await publicInput.waitFor();
 assert.equal(await publicInput.inputValue(),'shared');
 await captureLayout(page,page.locator('#root'),'public-page','filled');
 await page.getByRole('button',{name:'删除第 2 个变量',exact:true}).click();
 await page.getByRole('button',{name:'删除第 1 个变量',exact:true}).click();
 await captureLayout(page,page.locator('#root'),'public-page','empty');
 await page.getByRole('button',{name:'重置',exact:true}).click();
 await publicInput.waitFor();
 ownerLabel='new-owner-value';holdLoad=true;
 await page.evaluate(()=>window.envFixture.owner.adoptUserScope('final-owner'));
 await page.getByRole('status').waitFor();
 assert.equal(await page.getByRole('button',{name:'保存',exact:true}).isDisabled(),true,'new owner cannot submit a reset empty table before loading');
 releaseLoad?.();holdLoad=false;
 await page.waitForFunction(()=>document.querySelector('input[aria-label="第 1 个变量值"]')?.value==='new-owner-value');
 assert.equal(await publicInput.inputValue(),'new-owner-value');
 const beforeLogoutWrites=writes.length;
 await page.evaluate(()=>window.envFixture.owner.clearUserScope());
 assert.equal(await page.getByRole('button',{name:'保存',exact:true}).isDisabled(),true,'signed-out owner cannot save');
 assert.equal(writes.length,beforeLogoutWrites,'scope reset does not issue a PUT');
 assert.deepEqual(errors,[]);console.log('PASS shared environment editor and unified managed device tabs: masked secrets, keep/empty/delete, retry, draft cleanup, basic read-only, normal device save, inline owner reload and single inline editor');
} finally {await browser.close();}
