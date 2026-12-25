import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {closeFixturePage} from './fixtures/browserPage.mjs';

assert.ok(process.env.CHAT_TEST_URL, 'CHAT_TEST_URL must select an isolated source-test port');
const configured = new URL(process.env.CHAT_TEST_URL);
assert.ok(configured.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(configured.hostname) && configured.port,
 'CHAT_TEST_URL must name an explicit loopback HTTP port');
const origin = configured.origin;
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || '/tmp/anywhere-browser/node_modules/playwright');
const browser=await chromium.launch({headless:true});
const records=new Map(),calls=[];
let counter=0, failRename=false, streamText='first line 可选中文\r\nsecond line\r\n$ ';
const errors=[];
const inputPath = '/api/terminals/input';
const isInput = request => request.method() === 'POST' && new URL(request.url()).pathname === inputPath;
const inputText = body => Buffer.from(body.data_base64, 'base64').toString('utf8');
const inputBodies = (since = 0) => calls.slice(since).filter(call => call.path === inputPath).map(call => call.body);
let nextInputReceipt;
function holdNextInputReceipt() {
 let release;
 nextInputReceipt = new Promise(resolve => { release = resolve; });
 return release;
}
let page;
try {
 page=await browser.newPage({viewport:{width:1280,height:800},locale:'zh-CN'});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route(`${origin}/terminal-fixture`,route=>route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}));
 await page.route('**/api/**',async route=>{
   const req=route.request(),url=new URL(req.url());
   if(!url.pathname.startsWith('/api/'))return route.continue();
   const body=req.method()==='GET'?null:req.postDataJSON(); calls.push({path:url.pathname,body});
   const json=value=>route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
   if(url.pathname==='/api/terminals/list')return json({terminals:[...records.values()].filter(row=>row.session_id===url.searchParams.get('session_id'))});
   if(url.pathname==='/api/terminals/open') {const row={terminal_id:`t${++counter}`,session_id:body.session_id,label:body.label,cwd:'/project',device_id:'local',root:'/'}; records.set(row.terminal_id,row);return json(row);}
   if(url.pathname==='/api/terminals/output') {
     const offset=body.offset,output=Buffer.from(streamText).subarray(offset).toString();
     return route.fulfill({contentType:'text/event-stream',body:output?`event: output\ndata: ${JSON.stringify({event:'output',data_base64:Buffer.from(output).toString('base64'),next_offset:Buffer.byteLength(streamText)})}\n\n`:''});
   }
   if (url.pathname === inputPath) {
     const gate = nextInputReceipt;
     nextInputReceipt = undefined;
     const overrides = gate ? await gate : undefined;
     return json({ terminal_id: 'fixture-runtime-terminal', input_id: body.input_id, accepted: true, duplicate: false, ...overrides });
   }
   if(url.pathname==='/api/terminals/resize')return json({accepted:true});
   if(url.pathname==='/api/terminals/rename') {
     if(failRename)return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'rename rejected',code:'INVALID_ARGUMENT'})});
     records.get(body.terminal_id).label=body.label;return json(body);
   }
   if(url.pathname==='/api/terminals/reorder')return json({ok:true});
   if(url.pathname==='/api/terminals/close'){records.delete(body.terminal_id);return json({state:'closed'});}
   if(url.pathname==='/api/sessions/processes/log')return route.fulfill({contentType:'text/event-stream',body:`event: log\ndata: ${JSON.stringify({type:'log',data:'child output\r\n',next_offset:14})}\n\nevent: end\ndata: {"type":"end","reason":"exited"}\n\n`});
   return route.fulfill({status:501,body:'{}'});
 });
 await page.goto(`${origin}/terminal-fixture`);
 async function attachFixture() { await page.evaluate(async()=>{
   await import('/src/styles/tokens.css');await import('/src/styles/common.css');await import('/src/styles/theme/light.css');await import('/node_modules/element-plus/dist/index.css');
   const {createApp,h,ref}=await import('/node_modules/.vite/deps/vue.js');
   const {default:ElementPlus}=await import('/node_modules/.vite/deps/element-plus.js');
   const {default:Panel}=await import('/src/components/chat/TerminalPanel.vue');
   (await import('/src/utils/userScope.ts')).adoptUserScope('terminal-fixture-owner');
   const session=ref('fixture'),process=ref(null),visible=ref(true),active=ref(true);
   const app=createApp({setup(){return()=>h('div',{style:'height:700px;width:650px'},visible.value?h(Panel,{sessionId:session.value,process:process.value,active:active.value,devices:[{device_id:'local',name:'本机',type:'local',enabled:true}]}):null)}});
   app.use(ElementPlus);app.use((await import('/src/i18n/index.ts')).i18n);app.mount('#root');window.fixture={app,session,process,visible,active};
 }); }
 await attachFixture();
 async function create() {
   const add=page.getByRole('button',{name:'新建终端',exact:true});await add.first().click();
   await page.getByRole('dialog').getByRole('button',{name:'新建终端',exact:true}).click();
   await page.locator('.xterm-screen').last().waitFor();
   await page.getByRole('dialog').waitFor({state:'hidden'});
 }
 await create();
 await page.getByRole('tab',{name:'终端 1',exact:false}).waitFor();
 assert.equal(await page.getByRole('tab',{name:'终端 1',exact:false}).getAttribute('title'),'终端 1\n本机 (local)\nt1');
 await page.waitForFunction(()=>document.querySelector('.terminal-xterm.active .xterm-rows')?.textContent.includes('设备：本机（local）'));
 const textarea = page.locator('.terminal-xterm.active .xterm-helper-textarea');
 await textarea.focus();
 // Hold the first Runtime receipt while real xterm key events accumulate.
 const releaseFirstReceipt = holdNextInputReceipt();
 try {
   const [firstRequest] = await Promise.all([page.waitForRequest(isInput), page.keyboard.type('e')]);
   const first = firstRequest.postDataJSON();
   assert.equal(inputText(first), 'e', 'one key starts the first batch before the rest of the command exists');
   assert.equal(first.terminal_id, 't1');
   assert.ok(first.input_id);
   await page.keyboard.type('cho hello');
   await page.keyboard.press('Enter');
   await page.keyboard.press('Control+c');
   assert.deepEqual(inputBodies().map(inputText), ['e'], 'no additional request while the first receipt is held');
   const nextReceipt = page.waitForResponse(response => isInput(response.request()) && response.request().postDataJSON().input_id !== first.input_id);
   releaseFirstReceipt();
   const response = await nextReceipt;
   assert.ok(response.ok());
   assert.equal(await response.finished(), null);
   const batches = inputBodies();
   assert.deepEqual(batches.map(inputText), ['e', 'cho hello\r\x03']);
   assert.deepEqual(batches.map(body => body.terminal_id), ['t1', 't1']);
 } finally { releaseFirstReceipt(); }
 // Drag select terminal output and wait over multiple poll intervals: focus/selection must stay intact.
 const row=page.locator('.terminal-xterm.active .xterm-rows > div').filter({hasText:'first line'}).first();const box=await row.boundingBox();
 assert.ok(box,'rendered output line is visible');
 await page.mouse.move(box.x+15,box.y+box.height/2);await page.mouse.down();await page.mouse.move(box.x+140,box.y+box.height/2,{steps:20});await page.mouse.up();
 streamText+='\r\nnew streamed chunk\r\n';
 const resizeCheckpoint=calls.filter(call=>call.path==='/api/terminals/resize').length;
 await page.evaluate(()=>{for(let i=0;i<20;i++){document.querySelector('#root').classList.toggle('fixture-stable-geometry');}});
 await page.waitForTimeout(600);
 assert.equal(calls.filter(call=>call.path==='/api/terminals/resize').length,resizeCheckpoint,'output and ancestor mutations at unchanged geometry never resize the PTY');
 assert.ok(await page.locator('.terminal-xterm.active .xterm-selection > div').count(),'xterm selection survives polling');
 assert.equal(await page.locator('.terminal-xterm.active .xterm-rows').evaluate(el=>el.textContent.split('设备：本机（local）').length-1),1,'product identity is written once before replay, never once per poll');
 assert.ok(calls.filter(call=>call.path==='/api/terminals/output'&&call.body.offset>0).every(call=>call.body.offset<=Buffer.byteLength(streamText)),'product identity never advances the device byte cursor');
 await page.getByRole('tab',{name:'终端 1',exact:false}).dblclick();
 await page.getByRole('textbox',{name:'重命名'}).fill('My shell');await page.getByRole('textbox',{name:'重命名'}).press('Enter');
 await page.getByRole('tab',{name:'My shell',exact:false}).waitFor();
 failRename=true;
 await page.getByRole('tab',{name:'My shell',exact:false}).dblclick();await page.getByRole('textbox',{name:'重命名'}).fill('Rejected');await page.getByRole('textbox',{name:'重命名'}).press('Enter');
 await page.getByRole('alert').filter({hasText:'rename rejected'}).waitFor();
 assert.equal(await page.getByRole('button', { name: '恢复输入', exact: true }).count(), 0, 'a rename error is not an input error');
 assert.equal(await page.getByRole('tab',{name:'Rejected',exact:false}).count(),0);failRename=false;
 // Add another terminal. Renaming the first frees number 1, so the smallest unused default name is chosen.
 await create();await page.getByRole('tab',{name:'终端 1',exact:false}).waitFor();
 const liveIdsBeforeReload=[...records.keys()];
 await page.reload();await attachFixture();
 await page.getByRole('tab',{name:'终端 1',exact:false}).waitFor();
 assert.equal(await page.getByRole('tab',{selected:true}).textContent(),'终端 1');
 assert.deepEqual([...records.keys()],liveIdsBeforeReload);
 assert.equal(calls.filter(call=>call.path==='/api/terminals/open').length,2);
 // Only the currently selected tab is observed; switching resumes at its consumed cursor without closing a PTY.
 await page.waitForTimeout(100);let checkpoint=calls.length;
 await page.waitForTimeout(550);
 let recent=calls.slice(checkpoint).filter(c=>c.path==='/api/terminals/output');
 assert.ok(recent.length>0);assert.ok(recent.every(c=>c.body.terminal_id==='t2'));
 await page.getByRole('tab',{name:'My shell',exact:false}).click();await page.waitForTimeout(100);checkpoint=calls.length;
 await page.waitForTimeout(550);
 recent=calls.slice(checkpoint).filter(c=>c.path==='/api/terminals/output');
 assert.ok(recent.length>0);assert.ok(recent.every(c=>c.body.terminal_id==='t1'&&c.body.offset>0));
 const closedBeforePause=calls.filter(c=>c.path==='/api/terminals/close').length;
 await page.evaluate(()=>window.fixture.active.value=false);await page.waitForTimeout(100);checkpoint=calls.length;
 await page.waitForTimeout(550);
 assert.equal(calls.slice(checkpoint).filter(c=>c.path==='/api/terminals/output'||c.path==='/api/sessions/processes/log').length,0);
 assert.equal(calls.filter(c=>c.path==='/api/terminals/close').length,closedBeforePause);
 await page.evaluate(()=>window.fixture.active.value=true);await page.waitForTimeout(300);
 assert.ok(calls.slice(checkpoint).some(c=>c.path==='/api/terminals/output'&&c.body.terminal_id==='t1'&&c.body.offset>0));
 await page.getByRole('tab',{name:'终端 1',exact:false}).dragTo(page.getByRole('tab',{name:'My shell',exact:false}));
 await page.waitForTimeout(100);
 assert.ok(calls.some(c=>c.path==='/api/terminals/reorder'&&c.body.terminal_ids.join(',')==='t2,t1'));

 // Confirm one prefix, then give the next batch a mismatched receipt.
 const firstTab = page.getByRole('tab', { name: 'My shell', exact: false });
 const secondTab = page.getByRole('tab', { name: '终端 1', exact: false });
 const resumeChinese = page.getByRole('button', { name: '恢复输入', exact: true });
 await firstTab.click();
 await textarea.focus();
 const failureStart = calls.length;
 const [prefixReceipt] = await Promise.all([page.waitForResponse(response => isInput(response.request())), page.keyboard.type('x')]);
 assert.equal(await prefixReceipt.finished(), null);
 const releaseStaleReceipt = holdNextInputReceipt();
 try {
   const [failedRequest] = await Promise.all([page.waitForRequest(isInput), page.keyboard.type('q')]);
   assert.equal(inputText(failedRequest.postDataJSON()), 'q');
   await page.keyboard.type('queued');
   await page.keyboard.press('Enter');
   releaseStaleReceipt({ input_id: 'fixture-stale-input' });
   const inputAlert = page.getByRole('alert').filter({ hasText: '无法确认终端是否收到输入。' });
   await inputAlert.waitFor();
   assert.match(await inputAlert.innerText(), /恢复输入前，请检查终端当前行。/);
   await page.keyboard.press('Enter');
   assert.deepEqual(inputBodies(failureStart).map(inputText), ['x', 'q'], 'Enter after the failure is also blocked');

   await secondTab.click();
   await resumeChinese.waitFor({ state: 'hidden' });
   await textarea.focus();
   const [otherReceipt] = await Promise.all([page.waitForResponse(response => isInput(response.request())), page.keyboard.type('z')]);
   assert.equal(otherReceipt.request().postDataJSON().terminal_id, 't2');
   await firstTab.click();
   await resumeChinese.waitFor();
   const ptysBeforeRecovery = [...records.keys()];
   const resourceCallsBeforeRecovery = calls.filter(call => ['/api/terminals/open', '/api/terminals/close'].includes(call.path)).length;
   await page.evaluate(() => { window.fixture.session.value = 'another-session'; });
   await firstTab.waitFor({ state: 'detached' });
   await page.evaluate(() => { window.fixture.session.value = 'fixture'; });
   await firstTab.waitFor();
   await resumeChinese.waitFor();
   await textarea.focus();
   await page.keyboard.press('Enter');
   await page.reload();
   await attachFixture();
   await firstTab.waitFor();
   await resumeChinese.waitFor();
   await textarea.focus();
   await page.keyboard.press('Enter');
   assert.deepEqual([...records.keys()], ptysBeforeRecovery);
   assert.equal(calls.filter(call => ['/api/terminals/open', '/api/terminals/close'].includes(call.path)).length, resourceCallsBeforeRecovery);
   assert.deepEqual(inputBodies(failureStart).map(inputText), ['x', 'q', 'z'], 'the same PTY blocks Enter after navigation and reload');
   await resumeChinese.click();
   await resumeChinese.waitFor({ state: 'hidden' });
   await textarea.focus();
   const [freshReceipt] = await Promise.all([page.waitForResponse(response => isInput(response.request())), page.keyboard.type('y')]);
   assert.ok(freshReceipt.ok());
   assert.deepEqual(inputBodies(failureStart).map(body => [body.terminal_id, inputText(body)]), [
     ['t1', 'x'], ['t1', 'q'], ['t2', 'z'], ['t1', 'y'],
   ]);
 } finally { releaseStaleReceipt(); }

 // Child process logs are read-only and their close action never kills the process.
 await page.evaluate(()=>{window.fixture.active.value=false;window.fixture.process.value={process_id:'p1',agent_id:'child',device_id:'local',description:'Child log',state:'running',started_at:null};});
 await page.getByRole('tab',{name:'Child log',exact:false}).waitFor();
 await page.waitForTimeout(150);
 assert.equal(calls.filter(c=>c.path==='/api/sessions/processes/log').length,0);
 await page.evaluate(()=>window.fixture.active.value=true);
 await page.waitForTimeout(150);
 assert.deepEqual(calls.find(c=>c.path==='/api/sessions/processes/log').body,{session_id:'fixture',agent_id:'child',process_id:'p1',offset:0});
 const inputCount=calls.filter(c=>c.path==='/api/terminals/input').length;
 await page.locator('.terminal-xterm.active .xterm-helper-textarea').focus();await page.keyboard.type('should not send');
 assert.equal(calls.filter(c=>c.path==='/api/terminals/input').length,inputCount);
 const closeCount=calls.filter(c=>c.path==='/api/terminals/close').length;
 await page.getByRole('tab',{name:'Child log',exact:false}).getByRole('button').click();
 await page.evaluate(()=>window.fixture.process.value=null);
 assert.equal(calls.filter(c=>c.path==='/api/terminals/close').length,closeCount);
 // Current tab context menu closes the other live terminal and nothing outside this panel.
 const current=page.getByRole('tab',{name:'My shell',exact:false});await current.click({button:'right'});
 await page.getByRole('menuitem',{name:'关闭其他终端'}).click();
 await page.waitForTimeout(150);assert.equal(await page.getByRole('tab').count(),1);
 // A page-view remount restores the same product-owned terminal rather than creating a second PTY.
 await page.evaluate(()=>window.fixture.visible.value=false);await page.waitForTimeout(80);
 await page.evaluate(()=>window.fixture.visible.value=true);
 await page.getByRole('tab',{name:'My shell',exact:false}).waitFor();
 assert.equal(calls.filter(c=>c.path==='/api/terminals/open').length,2);
 assert.equal(await page.getByRole('tab').count(),1);
 // Hidden SideDock-like ancestors can reveal without a size change; the xterm must still render and fit.
 await page.evaluate(()=>{document.querySelector('#root').style.visibility='hidden';});
 await page.evaluate(()=>{document.querySelector('#root').style.visibility='visible';document.querySelector('#root > div').style.width='850px';});
 await page.waitForTimeout(150);
 const sizes=calls.filter(c=>c.path==='/api/terminals/resize').map(c=>c.body.cols);
 assert.ok(Math.max(...sizes)>Math.min(...sizes),'fit responds to dynamic panel resize');
 // Session change disposes old output loops; restoring a different session never brings the previous child identity.
 await page.evaluate(()=>window.fixture.session.value='another-session');
 await page.getByRole('button',{name:'新建终端',exact:true}).waitFor();
 assert.equal(await page.getByRole('tab').count(),0);
 await page.evaluate(()=>window.fixture.session.value='fixture');
 await page.getByRole('tab',{name:'My shell',exact:false}).waitFor();
 // A real document reload loses every JS object; the durable backend record and raw output restore the same id.
 const opensBeforeReload=calls.filter(c=>c.path==='/api/terminals/open').length;
 const closesBeforeReload=calls.filter(c=>c.path==='/api/terminals/close').length;
 const restoredId=[...records.keys()][0];
 await page.reload();await attachFixture();
 await page.getByRole('tab',{name:'My shell',exact:false}).waitFor();
 await page.locator('.terminal-xterm.active .xterm-rows').getByText('first line', {exact:false}).waitFor();
 await textarea.focus();
 const restoredInputStart = calls.length;
 const [restoredReceipt] = await Promise.all([
   page.waitForResponse(response => isInput(response.request()) && inputText(response.request().postDataJSON()).endsWith('\r')),
   (async () => { await page.keyboard.type('alive'); await page.keyboard.press('Enter'); })(),
 ]);
 assert.ok(restoredReceipt.ok());
 assert.equal(calls.filter(c=>c.path==='/api/terminals/open').length,opensBeforeReload);
 assert.equal(calls.filter(c=>c.path==='/api/terminals/close').length,closesBeforeReload);
 const restoredInput = inputBodies(restoredInputStart);
 assert.equal(restoredInput.map(inputText).join(''), 'alive\r');
 assert.ok(restoredInput.every(body => body.terminal_id === restoredId));
 await page.screenshot({path:'/tmp/terminal-xterm-verified.png'});

 await page.evaluate(async () => (await import('/src/composables/useLocale.ts')).setLocale('en'));
 const overflowStart = calls.length;
 const releaseOverflowReceipt = holdNextInputReceipt();
 const resumeEnglish = page.getByRole('button', { name: 'Resume input', exact: true });
 try {
   const [pending] = await Promise.all([page.waitForRequest(isInput), page.keyboard.type('p')]);
   assert.equal(inputText(pending.postDataJSON()), 'p');
   // Use event-local clipboard data without reading or modifying the OS clipboard.
   await textarea.evaluate(target => {
     const clipboardData = new DataTransfer();
     clipboardData.setData('text/plain', 'z'.repeat(8 * 1024 * 1024 + 1));
     target.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
   });
   await page.getByRole('alert').filter({hasText:'Terminal input exceeded the buffer limit. Unsent input was discarded. Check the current line before resuming input.'}).waitFor();
   assert.equal(await resumeEnglish.isDisabled(), true);
   await page.keyboard.press('Enter');
   releaseOverflowReceipt();
   await page.getByRole('button', { name: 'Resume input', exact: true, disabled: false }).waitFor();
   await page.keyboard.press('Enter');
   assert.deepEqual(inputBodies(overflowStart).map(inputText), ['p'], 'overflow and subsequent keys send no bytes');
   await resumeEnglish.click();
   await resumeEnglish.waitFor({ state: 'hidden' });
   await textarea.focus();
   const [afterResume] = await Promise.all([page.waitForResponse(response => isInput(response.request())), page.keyboard.type('n')]);
   assert.ok(afterResume.ok());
   assert.deepEqual(inputBodies(overflowStart).map(inputText), ['p', 'n']);
 } finally { releaseOverflowReceipt(); }

 // Unmount disposes every stream/timer: wait across polling intervals and ensure no new calls appear.
 await page.evaluate(()=>window.fixture.visible.value=false);await page.waitForTimeout(100);
 const outputCount=calls.filter(c=>c.path==='/api/terminals/output').length;await page.waitForTimeout(700);
 assert.equal(calls.filter(c=>c.path==='/api/terminals/output').length,outputCount);

 await page.evaluate(async () => {
   window.fixture.app.unmount();
   const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
   const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
   const { default: Terminal } = await import('/src/components/chat/TerminalPanel.vue');
   const { default: Dock } = await import('/src/components/workspace/SideDock.vue');
   const { default: Launcher } = await import('/src/components/workspace/WorkbenchLauncher.vue');
   const { i18n } = await import('/src/i18n/index.ts');
   const selected = ref('shell');
   const panels = [
     { id: 'shell', kind: 'terminal', title: 'Fixture shell', icon: 'terminal', stable: true },
     { id: 'new', kind: 'new', title: 'Fixture launcher', icon: 'new' },
   ];
   const app = createApp({
     setup: () => () => h('div', { style: 'height:700px;width:650px;display:flex' }, [
       h(Dock, { panels, modelValue: selected.value, 'onUpdate:modelValue': value => { selected.value = value; } }, {
         panel: ({ panel, active }) => panel.kind === 'terminal'
           ? h(Terminal, { active, flat: true, sessionId: 'dock-fixture', instanceId: 'shell',
               devices: [{ device_id: 'local', name: 'Local', type: 'local' }],
               workspaces: [{ id: 'project', device_id: 'local', path: '/project' }] })
           : h(Launcher, { options: [{ id: 'files', icon: 'files', title: 'Fixture files' }] }),
       }),
     ]),
   });
   app.directive('drag-region', {});
   app.use(ElementPlus).use(i18n).mount('#root');
 });
 const dockOutput = page.locator('.xterm-rows').getByText('first line', { exact: false });
 await page.getByRole('button', { name: /\/project/ }).click();
 await dockOutput.waitFor();
 const dockPty = [...records.values()].find(row => row.session_id === 'dock-fixture').terminal_id;
 const dockCalls = calls.length;
 await page.getByRole('tab', { name: 'Fixture launcher' }).click();
 await page.getByRole('button', { name: 'Fixture files' }).waitFor();
 await dockOutput.waitFor({ state: 'detached', timeout: 3000 });
 await page.getByRole('tab', { name: 'Fixture shell' }).click();
 await dockOutput.waitFor();
 assert.ok(calls.slice(dockCalls).some(call => call.path === '/api/terminals/output' && call.body.terminal_id === dockPty));
 assert.equal(calls.slice(dockCalls).filter(call => ['/api/terminals/open', '/api/terminals/close'].includes(call.path)).length, 0);

 const releaseDockInput = holdNextInputReceipt();
 try {
   await textarea.focus();
   const [firstInput] = await Promise.all([page.waitForRequest(isInput), page.keyboard.type('a')]);
   assert.equal(firstInput.postDataJSON().terminal_id, dockPty);
   await page.keyboard.type('bc');
   await page.getByRole('tab', { name: 'Fixture launcher' }).click();
   await dockOutput.waitFor({ state: 'hidden' });
   const queuedInput = page.waitForResponse(response => isInput(response.request())
     && inputText(response.request().postDataJSON()) === 'bc');
   releaseDockInput();
   const receipt = await queuedInput;
   assert.equal(receipt.request().postDataJSON().terminal_id, dockPty);
   await dockOutput.waitFor({ state: 'detached' });
 } finally { releaseDockInput(); }

 assert.deepEqual(errors,[]);
 console.log('PASS xterm real DOM: gated input batching, Ctrl+C, localized input failures, stable selection, numbered tabs, rename success/failure, drag persistence, readonly child logs, batch close and unmount cancellation');
} finally {
 try { if (page) await closeFixturePage(page); }
 finally { await browser.close(); }
}
