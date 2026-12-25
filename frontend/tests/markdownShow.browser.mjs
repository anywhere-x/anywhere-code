// Actual product MarkdownRenderer; memory-only device files. No model or disk writes.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 860, height: 800 } });
  page.setDefaultTimeout(8000);
  const errors = [], reads = [], unexpected = [];
  let releaseRead;
  const delayed = new Promise(resolve => { releaseRead = resolve; });
  const content = new Map([
    ['/demo/hello world(1).md', '# REMOTE DOCUMENT\n\nShared **Markdown** content'],
    ['/demo/legacy.md', '# LEGACY DOCUMENT'],
    ['/demo/demo.html', '<button id="counter">0</button><script>document.getElementById("counter").onclick = function () { this.textContent = String(Number(this.textContent) + 1); };<\/script>'],
    ['/demo/chart.echarts', JSON.stringify({ xAxis:{type:'category',data:['A','B']},yAxis:{type:'value'},series:[{type:'bar',data:[2,5]}] })],
    ['/demo/flow.mmd', 'flowchart TD\n A["START"] --> B["END"]'],
    ['/demo/nested.md', '## NESTED DOCUMENT\n\n```show\n[HTML](file://remote/demo/demo.html)\n```'],
    ['/demo/delayed.md', '# LATE DOCUMENT'],
  ]);
  await page.route('**/show-fixture', route => route.fulfill({ contentType:'text/html', body:'<html><body><div id="fixture"></div></body></html>' }));
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const body = req.method() === 'GET' ? {} : req.postDataJSON();
    const json = value => route.fulfill({contentType:'application/json',body:JSON.stringify(value)});
    if (url.pathname === '/api/files/batch-stat') return json({ results:body.locations.map(location => ({location,stat:{type:'file',size:location.path.endsWith('large.md') ? 3*1024*1024 : 100}})) });
    if (url.pathname === '/api/files/read') {
      reads.push(body.location);
      if (body.location.path === '/demo/delayed.md') await delayed;
      if (!content.has(body.location.path)) return route.fulfill({status:404,body:JSON.stringify({error:'fixture missing'})});
      return route.fulfill({contentType:'text/plain',body:content.get(body.location.path)});
    }
    unexpected.push(url.pathname); return route.fulfill({status:501,body:'{}'});
  });
  await page.goto(`${origin}/show-fixture`);
  const source = '```show\n[远端文档](file://remote/demo/hello%20world%281%29.md)\n```';
  await page.evaluate(async source => {
    await import('/node_modules/element-plus/dist/index.css');
    const vue = await import('/node_modules/.vite/deps/vue.js');
    const { createPinia } = await import('/node_modules/.vite/deps/pinia.js');
    const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const { setAppContext, setRenderPinia } = await import('/src/view/vueRender.ts');
    (await import('/src/utils/userScope.ts')).adoptUserScope('show-fixture');
    const app = vue.createApp({ render:()=>null });
    const pinia = createPinia();
    app.use(pinia);app.use(ElementPlus);app.mount(document.createElement('div'));
    setAppContext(app._context);setRenderPinia(pinia);
    const props = vue.reactive({content:source,deviceId:'local'});
    const show = vue.ref(true);
    let dispose;
    const draw = () => {
      if (!show.value) { dispose?.();return; }
      dispose=renderContentItem({id:'show-answer',key:'show-answer',kind:'answer',text:props.content,streaming:false,rev:1},document.getElementById('fixture'),{sessionId:'show-session',currentDeviceId:props.deviceId});
    };
    vue.watch(()=>[props.content,props.deviceId,show.value],draw,{immediate:true});
    window.__showProps=props;window.__showMount=show;
  }, source);
  await page.getByRole('heading',{name:'REMOTE DOCUMENT',exact:true}).waitFor().catch(async error => {
    console.error('Answer render output:', await page.locator('#fixture').innerText());
    console.error('File reads:', reads, 'Page errors:', errors);
    throw error;
  });
  assert.ok(reads.some(r=>r.deviceId==='remote'&&r.path==='/demo/hello world(1).md'));
  async function replace(text) { await page.evaluate(text=>{window.__showProps.content=text;},text); }
  const showFile = (path, name='File') => '```show\n['+name+'](file://remote'+path+')\n```';
  await replace('```show\n[remote]::/demo/legacy.md\n```');
  await page.getByRole('heading',{name:'LEGACY DOCUMENT',exact:true}).waitFor();
  await replace(showFile('/demo/nested.md'));
  await page.getByRole('heading',{name:'NESTED DOCUMENT',exact:true}).waitFor();
  await page.frameLocator('iframe').getByRole('button',{name:'0',exact:true}).click();
  await page.frameLocator('iframe').getByRole('button',{name:'1',exact:true}).waitFor();
  assert.equal(await page.locator('iframe').getAttribute('sandbox'),'allow-scripts');
  await replace(showFile('/demo/chart.echarts'));
  await page.locator('canvas').waitFor();assert.equal(await page.locator('iframe').count(),0);
  await replace(showFile('/demo/flow.mmd'));
  await page.locator('svg[id^="md-mmd-"]').waitFor();
  await replace(showFile('/demo/large.md'));
  await page.getByRole('link').filter({hasText:'large.md'}).waitFor();
  assert.ok(!reads.some(r=>r.path==='/demo/large.md'));
  await replace(showFile('/demo/missing.md'));
  await page.getByText('fixture missing',{exact:false}).waitFor();
  const beforeInvalid=reads.length;
  await replace('```show\n[bad](https://example.com/file.md)\n```');
  await page.waitForLoadState('networkidle');assert.equal(reads.length,beforeInvalid);
  const lateRequest=page.waitForRequest(r=>r.url().endsWith('/api/files/read')&&r.postDataJSON().location.path==='/demo/delayed.md');
  await replace(showFile('/demo/delayed.md'));await lateRequest;
  await replace('AFTER REPLACE');await page.getByText('AFTER REPLACE',{exact:true}).waitFor();
  const lateResponse=page.waitForResponse(r=>r.url().endsWith('/api/files/read'));
  releaseRead();await lateResponse;await page.waitForLoadState('networkidle');
  assert.equal(await page.getByRole('heading',{name:'LATE DOCUMENT',exact:true}).count(),0);
  await page.evaluate(()=>{window.__showMount.value=false;});
  // The skeleton hands the live answer host to the committed item, even when the text is identical.
  await page.evaluate(async () => {
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const host = document.getElementById('fixture');
    const text = '```html\n' + `<button id="pick">Pick</button><button id="send" disabled>Send</button>
      <script>
        let choice;
        const refresh = () => send.disabled = !choice || window.anywhere_info?.().status !== 'open';
        pick.onclick = () => { choice = 'B'; refresh(); };
        send.onclick = () => anywhere_action({ choice });
        addEventListener('anywhere_info_change', refresh);
        refresh();
      </script>` + '\n```';
    window.__replies = [];
    const htmlAnswers = {
      info: () => ({ status: 'open' }),
      submit: async action => window.__replies.push(action),
    };
    const paint = streaming => renderContentItem({ key: streaming ? 'preview' : 'answer', kind: 'answer',
      streaming, rev: streaming ? 1 : 2, text }, host, { sessionId: 'mock', htmlAnswers });
    paint(true);
    window.__commit = () => { window.__disposeAnswer = paint(false); };
  });
  const card = page.frameLocator('iframe');
  await card.getByRole('button', { name: 'Pick' }).click();
  const send = card.getByRole('button', { name: 'Send' });
  assert.ok(await send.isDisabled(), 'a preview cannot submit under a transient identity');
  await page.evaluate(() => window.__commit());
  await card.locator('#send:enabled').waitFor();
  await send.click();
  await page.waitForFunction(() => window.__replies.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__replies), [{ answer_id: 'answer', block: 0, data: { choice: 'B' } }]);
  await page.evaluate(() => window.__disposeAnswer());
  // Draft edits keep DOM identity. Acknowledgements update control state without replaying effects.
  await page.evaluate(async () => {
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const { ref } = await import('/node_modules/.vite/deps/vue.js');
    const host = document.getElementById('fixture');
    const text = '```html\n' + `<fieldset><button id="edit">Edit</button><output></output>
      <button data-anywhere-confirm>Confirm</button></fieldset><script>
      window.draws = 0; window.plays = 0;
      const out = document.querySelector('output');
      const update = anywhere_card({initial: null, text: v => 'Selected ' + v.id,
        render(v) { window.draws++; out.textContent = v?.id ?? 'empty'; }});
      // A template can paint its default after registering. Restored data must win once, without replaying effects.
      out.textContent = 'empty';
      document.querySelector('#edit').onclick = () => {
        update({id:2,extra:'private'});
        window.plays++;
        window.effect = out.animate([{opacity:0.8},{opacity:1}],{duration:1000,iterations:Infinity});
      };
      </script>` + '\n```';
    const current = ref({status:'open'});
    window.__state = state => { current.value = state; };
    window.__replies = [];
    const htmlAnswers = { info: () => current.value, submit: async action => {
      window.__replies.push(action); current.value = { status:'sending' };
    }};
    const mount = () => renderContentItem({key:'stable',kind:'answer',rev:3,text},host,{htmlAnswers});
    let dispose = mount();
    window.__reopen = () => { dispose(); dispose = mount(); };
    window.__disposeAnswer = () => dispose();
  });
  const confirm = card.getByRole('button', {name:'Confirm'});
  await card.getByText('empty',{exact:true}).waitFor();
  const cardBorder = () => card.locator('fieldset').evaluate(el => getComputedStyle(el).borderTopWidth);
  assert.equal(await cardBorder(), '0px', 'the confirmation group has no browser-supplied border');
  await card.locator('fieldset').evaluate(el => {
    const style = document.createElement('style');
    style.textContent = 'fieldset { border: 3px solid gold; }';
    el.ownerDocument.head.append(style);
  });
  assert.equal(await cardBorder(), '3px', 'the template may supply its own border');
  assert.equal(await confirm.isDisabled(),true);
  await card.getByRole('button',{name:'Edit'}).click();
  await confirm.click();
  await page.waitForFunction(() => window.__replies.length === 1);
  assert.deepEqual(await page.evaluate(() => window.__replies), [{answer_id:'stable',block:0,text:'Selected 2',data:{id:2,extra:'private'}}]);
  await card.locator('fieldset:disabled').waitFor();
  await page.evaluate(() => window.__state({status:'answered',data:{extra:'private',id:2}}));
  await card.locator('html[data-anywhere-status=answered]').waitFor();
  const animationState = () => card.locator('output').evaluate(el => [window.draws,window.plays,el.getAnimations().includes(window.effect)]);
  assert.deepEqual(await animationState(), [2,1,true]);
  await page.evaluate(() => window.__reopen());
  await card.locator('html[data-anywhere-status=answered]').waitFor();
  assert.equal(await cardBorder(), '0px', 'reopened cards stay borderless');
  assert.ok(await card.getByRole('button', { name: 'Edit' }).isDisabled(), 'controls stay locked after reopening');
  assert.equal(await card.locator('output').innerText(), '2', 'initial paint must not erase the saved choice');
  assert.deepEqual(await animationState(), [1,0,false]);
  await page.evaluate(() => window.__disposeAnswer());
  // Dispose a single ancestor while the outer renderer remains mounted. Nested sync and
  // late async handles must be destroyed exactly once, without clearing sibling resources.
  const lifecycle = await page.evaluate(async baseline => {
    const { Renderer, createFileRefComponent } = await import('/node_modules/.vite/deps/@anywhere-x_markdown-renderer.js');
    const { createEmbeddedFileComponent } = await import('/src/utils/markdownShow.ts');
    const factory = baseline ? createFileRefComponent : createEmbeddedFileComponent;
    const counts = { mounted:0, destroyed:0, asyncDestroyed:0, siblingDestroyed:0, fallbackDestroyed:0 };
    let resolveAsync;
    const asyncHandle = new Promise(resolve => { resolveAsync=resolve; });
    const source = name => '```show\n[remote]::/demo/'+name+'.md\n```';
    const handles = new Map();
    const callbacks = {
      getFileDescription:async symbol=>({fileName:symbol.endsWith('binary.bin')?'binary.bin':'document.md',fileSize:100}),
      getFileContent:async symbol=>symbol.includes('outer.md')
        ? '```probe\nchild\n```\n\n'+source('inner')+'\n\n```slow\npending\n```'
        : '```probe\ngrandchild\n```\n\n```show\n[remote]::/demo/binary.bin\n```',
      getResourceUrl:()=>'',
      fileComponent:()=>({destroy(){counts.fallbackDestroyed++;}}),
    };
    const file=factory(callbacks);
    const show={...file,mount(target,code,context){const handle=file.mount(target,code,context);handles.set(code.text,handle);return handle;}};
    const host=document.createElement('div');document.body.append(host);
    const renderer=new Renderer(host,{components:{show,
      probe:{mount(target,code){counts.mounted++;target.textContent=code.text;return {destroy(){counts.destroyed++;}};}},
      slow:{mount(){return asyncHandle;}},
      sibling:{mount(target){target.textContent='SIBLING';return {destroy(){counts.siblingDestroyed++;}};}},
    }});
    renderer.setContent(source('outer')+'\n\n```sibling\nkeep\n```');
    await new Promise(resolve=>setTimeout(resolve,0));
    const outer=handles.get('[remote]::/demo/outer.md');
    outer.destroy();outer.destroy();
    const afterParent={...counts,siblingPresent:host.textContent.includes('SIBLING')};
    resolveAsync({destroy(){counts.asyncDestroyed++;}});
    await new Promise(resolve=>setTimeout(resolve,0));
    const afterAsync={...counts};
    renderer.destroy();
    return {afterParent,afterAsync,afterRoot:{...counts}};
  }, process.env.SHOW_LIFECYCLE_BASELINE==='1');
  assert.equal(lifecycle.afterParent.mounted,2);
  assert.equal(lifecycle.afterParent.destroyed,2,'parent disposal must immediately destroy both nested resource levels');
  assert.equal(lifecycle.afterParent.fallbackDestroyed,1,'parent disposal destroys nested file cards');
  assert.equal(lifecycle.afterParent.siblingDestroyed,0);
  assert.equal(lifecycle.afterParent.siblingPresent,true);
  assert.equal(lifecycle.afterAsync.asyncDestroyed,1,'late async component handles are reclaimed');
  assert.equal(lifecycle.afterRoot.destroyed,2,'root disposal cannot destroy nested handles twice');
  assert.equal(lifecycle.afterRoot.fallbackDestroyed,1);
  assert.equal(lifecycle.afterRoot.siblingDestroyed,1);
  assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
  console.log('PASS actual MarkdownRenderer show: Markdown file links, encoded remote paths, legacy references, nested HTML sandbox interaction, ECharts/Mermaid, large-file fallback, errors, invalid links, stale reads; ancestor-owned recursive destruction, sibling isolation, late async handles, idempotent disposal');
} finally { await browser.close(); }
