// Real process/editor components and current API requests; fixtures intercept every write.
import assert from 'node:assert/strict';import{createRequire}from'node:module';
const{chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const origin=process.env.CHAT_TEST_URL||'http://127.0.0.1:9002',calls=[];const browser=await chromium.launch({headless:true});
const initial={name:'reader',state_key:'product/reader',source:'local',editable:true,enabled:true,description:'读取资料',system_prompt:'读取并汇报',discovered_from:null,model_mode:'automatic',model_selection:null,model_source:'inherit',definition:{name:'reader',system_prompt:'读取并汇报',tools:[]}};
try{
 const page=await browser.newPage({locale: "zh-CN"});page.setDefaultTimeout(10000);const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.route(`${origin}/b6-settings`,r=>r.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}));
 await page.route('**/api/**',async route=>{const req=route.request(),url=new URL(req.url());if(!url.pathname.startsWith('/api/'))return route.continue();const body=req.method()==='GET'?null:req.postDataJSON();calls.push({path:url.pathname,body});const json=v=>route.fulfill({contentType:'application/json',body:JSON.stringify(v)});if(url.pathname==='/api/subagents/options')return json({tools:[{name:'Read',label:'读取文件'}],skills:[{name:'review',label:'审查技能'}],permissions:[]});if(url.pathname==='/api/models/available')return json({items:[]});if(url.pathname==='/api/subagents/upsert')return json(initial);if(url.pathname==='/api/subagents')return json({items:[initial]});return route.fulfill({status:501,body:'{}'});});
 await page.goto(`${origin}/b6-settings`);
 await page.evaluate(async initial=>{
  await import('/src/styles/common.css');await import('/src/styles/theme/light.css');await import('/node_modules/element-plus/dist/index.css');
  const{createApp,h,ref}=await import('/node_modules/.vite/deps/vue.js');const{default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
  const source=await(await fetch('/src/stores/app.ts')).text();const{createPinia}=await import(source.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
  const{default:Process}=await import('/src/components/chat/ActiveProcessList.vue');const{default:Editor}=await import('/src/components/settings/SubagentEditor.vue');
  const view=ref('process'),openCalls=[];const app=createApp({setup(){return()=>h('main',{style:'padding:300px 40px 0;position:relative'},view.value==='process'?h(Process,{processes:[{process_id:'p1',device_id:'local',description:'真实后台任务',state:'running',started_at:new Date(Date.now()-5000).toISOString()}],onOpen:(...args)=>openCalls.push(args)}):h(Editor,{open:true,item:initial}))}});app.use(createPinia());app.use(ElementPlus);app.use((await import("/src/i18n/index.ts")).i18n).mount('#root');window.__b6={app,view,openCalls};
 },initial);
 const chip=page.getByRole('button',{name:'后台进程 (1)',exact:true});
 assert.equal(await chip.getAttribute('title'),'后台进程 (1)');assert.equal(await chip.getAttribute('aria-expanded'),null);assert.equal(await chip.getAttribute('aria-haspopup'),null);
 await chip.click();assert.deepEqual(await page.evaluate(()=>window.__b6.openCalls),[[]]);
 await chip.focus();await page.keyboard.press('Enter');await page.keyboard.press('Space');assert.deepEqual(await page.evaluate(()=>window.__b6.openCalls),[[],[],[]]);
 assert.equal(await page.getByRole('dialog').count(),0);assert.equal(await page.getByRole('menu').count(),0);assert.equal(await page.locator('[popover], .process-popover').count(),0);assert.equal(calls.filter(c=>c.path==='/api/sessions/processes/stop').length,0);
 await page.evaluate(()=>window.__b6.view.value='editor');await page.getByRole('dialog',{name:'编辑子智能体'}).waitFor();
 const tools=page.getByRole('radiogroup',{name:'内置工具配置方式'}),skills=page.getByRole('radiogroup',{name:'技能配置方式'});
 assert.equal(await tools.getByRole('radio',{name:'继承',exact:true}).isChecked(),true);assert.equal(await skills.getByRole('radio',{name:'继承',exact:true}).isChecked(),true);assert.equal(await tools.getByText('置空',{exact:true}).count(),0);assert.equal(await tools.getByRole('radio',{name:'排除',exact:true}).count(),1);
 async function save(){const before=calls.filter(c=>c.path==='/api/subagents/upsert').length;await page.getByRole('button',{name:'保存',exact:true}).click();for(let i=0;i<100&&calls.filter(c=>c.path==='/api/subagents/upsert').length===before;i++)await new Promise(r=>setTimeout(r,5));return calls.filter(c=>c.path==='/api/subagents/upsert').at(-1).body;}
 let body=await save();assert.equal(body.tools,null);assert.equal('skills' in body,false);
 await tools.getByText('指定工具',{exact:true}).click();await skills.getByText('指定技能',{exact:true}).click();
 await page.getByRole('button',{name:'保存',exact:true}).click();await page.getByText('请选择工具；跟随主智能体请切换为继承',{exact:true}).waitFor();assert.equal(calls.filter(c=>c.path==='/api/subagents/upsert').length,1);
 await page.getByRole('checkbox',{name:'读取文件',exact:true}).locator('..').click();body=await save();assert.deepEqual(body.tools,['Read']);assert.deepEqual(body.skills,[]);
 await page.getByRole('checkbox',{name:'审查技能',exact:true}).locator('..').click();body=await save();assert.deepEqual(body.tools,['Read']);assert.deepEqual(body.skills,['review']);
 await tools.getByText('继承',{exact:true}).click();await skills.getByText('继承',{exact:true}).click();body=await save();assert.equal(body.tools,null);assert.equal('skills' in body,false);
 assert.deepEqual(errors,[]);await page.evaluate(()=>window.__b6.app.unmount());console.log('PASS actual process chip emits payload-free open on click, Enter and Space without a dialog, popover or stop request; actual subagent editor normalizes historic empty tools to all, missing skills to all, allows explicit empty skill selection, sends exact selected/inherited requests; all business writes intercepted');
}finally{await browser.close();}
