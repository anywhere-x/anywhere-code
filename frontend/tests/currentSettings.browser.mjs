// Current settings components, real browser interaction, API fixtures only.
import assert from 'node:assert/strict';import{createRequire}from'node:module';
const{chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const origin=process.env.CHAT_TEST_URL||'http://127.0.0.1:9002',calls=[];const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage({locale: "zh-CN"});page.setDefaultTimeout(10000);await page.route(`${origin}/b5-settings`,r=>r.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}));
 await page.route('**/api/**',async route=>{const req=route.request(),url=new URL(req.url());if(!url.pathname.startsWith('/api/'))return route.continue();const body=req.method()==='GET'?null:req.postDataJSON();calls.push({path:url.pathname,body});const json=v=>route.fulfill({contentType:'application/json',body:JSON.stringify(v)});if(url.pathname==='/api/settings/device-env')return json({public_env:{},devices:[]});if(url.pathname==='/api/devices/status')return json({devices:[],engine_reachable:true});if(url.pathname==='/api/devices/update')return json({id:'local'});if(url.pathname==='/api/devices')return json({items:[],default_device_id:null});return route.fulfill({status:501,body:'{}'});});
 await page.goto(`${origin}/b5-settings`);
 await page.evaluate(async()=>{
  await import('/src/styles/common.css');await import('/src/styles/theme/light.css');await import('/node_modules/element-plus/dist/index.css');
  const{createApp,h,ref}=await import('/node_modules/.vite/deps/vue.js');const{default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
  const source=await(await fetch('/src/stores/app.ts')).text();const{createPinia}=await import(source.match(/from "([^"]*pinia.js[^"]*)"/)[1]);const{useAppStore}=await import('/src/stores/app.ts');
  const{default:Ring}=await import('/src/components/chat/ContextWindowRing.vue');const{default:Devices}=await import('/src/components/settings/DevicesSettings.vue');const value=ref({used:50,total:100}),view=ref('ring');const app=createApp({setup(){return()=>h('main',{style:'padding:200px'},view.value==='ring'?h(Ring,{contextWindow:value.value,onOpenDebug:()=>window.__opened=true}):h(Devices))}});const pinia=createPinia();app.use(pinia);app.use(ElementPlus);app.use((await import("/src/i18n/index.ts")).i18n).mount('#root');window.__b5={app,value,view,pinia,useAppStore};
 });
 await page.getByRole('button').hover();await page.getByRole('tooltip').waitFor();assert.match(await page.getByRole('tooltip').innerText(),/50 \/ 100.*50%/s);
 await page.getByRole('button').click();assert.equal(await page.evaluate(()=>window.__opened),true);
 await page.evaluate(()=>window.__b5.value.value={used:null,total:128000});assert.match(await page.getByRole('tooltip').innerText(),/用量未知 \/ 128K/);assert.doesNotMatch(await page.getByRole('tooltip').innerText(),/%/);
 await page.evaluate(()=>window.__b5.value.value={used:0,total:128000});assert.match(await page.getByRole('tooltip').innerText(),/0 \/ 128K.*0%/s);
 await page.evaluate(()=>window.__b5.value.value=null);assert.match(await page.getByRole('tooltip').innerText(),/用量未知 \/ 窗口未知/);assert.doesNotMatch(await page.getByRole('tooltip').innerText(),/系统提示词|工具|规则|技能/);
 await page.evaluate(()=>{window.__b5.view.value='devices';window.__b5.useAppStore(window.__b5.pinia).managedDevices=[{id:'builtin:local',device_id:'local',name:'本机',type:'local',managed_by:'builtin',enabled:true,sandbox_enabled:true,headers_configured:false,config:{root_path:'/fixture/devices/local'},created_at:'',updated_at:''},{id:'custom-local',device_id:'custom-local',name:'可编辑本地设备',type:'local',enabled:true,timeouts:{request:3000},sandbox_enabled:true,headers_configured:false,config:{root_path:'/workspace',resources_read_only:true},created_at:'',updated_at:''}];});
 // The standalone "内置设备" note was retired with the card relayout; the builtin row is identified by its heading and root path.
 await page.getByRole('heading',{name:'本机',exact:true}).waitFor();await page.getByText('/fixture/devices/local',{exact:true}).waitFor();
 // Builtin local is a supported device, so it now owns the card menu (33d2294c); the menu is edit-only: no test/toggle/delete for managed rows.
 const builtinMenu={edit:'编辑设备',forbidden:['测试连接','在 Anywhere 中停用','在 Anywhere 中启用','删除设备']},builtinMore=page.getByRole('button',{name:'本机：更多操作',exact:true}),menuItem=name=>page.getByRole('menuitem',{name,exact:true});
 assert.equal(await builtinMore.count(),1);await builtinMore.click();await menuItem(builtinMenu.edit).waitFor();assert.equal(await page.getByRole('menuitem').count(),1,'builtin local menu offers exactly one command');
 for(const action of builtinMenu.forbidden)assert.equal(await menuItem(action).count(),0,`${action} is not available for builtin local`);
 await builtinMore.click();await menuItem(builtinMenu.edit).waitFor({state:'hidden'});
 // The standalone per-card edit button was retired with the card relayout; the editor opens from the card menu.
 const editable='可编辑本地设备';await page.getByRole('button',{name:`${editable}：更多操作`,exact:true}).click();await page.getByRole('menuitem',{name:'编辑设备',exact:true}).click();await page.getByRole('dialog',{name:'编辑设备'}).waitFor();assert.equal(await page.getByText('保护资源目录',{exact:true}).count(),0);
 await page.getByRole('button',{name:'保存更改',exact:true}).click();await page.getByText('已更新',{exact:true}).waitFor();const update=calls.find(c=>c.path==='/api/devices/update');assert.deepEqual(update.body.config,{root_path:'/workspace'});assert.equal(JSON.stringify(update.body).includes('resources_read_only'),false);assert.equal('timeouts' in update.body,false);
 await page.evaluate(()=>window.__b5.app.unmount());console.log('PASS current Ring used/total actual hover+debug, unknown/zero/window facts; local device editor omits ineffective resources_read_only despite old stored config; all requests intercepted');
}finally{await browser.close();}
