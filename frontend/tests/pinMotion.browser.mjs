import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.route(`${origin}/pin-motion-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="scroll" class="skeleton-timeline" style="height:500px;width:800px;box-sizing:border-box;--hv-pin-h:350px"></div></body></html>' }));
  await page.goto(`${origin}/pin-motion-contract`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css');
    await import('/src/components/chat/ChatSkeletonTimeline.vue');
    const { RenderList } = await import('/tests/fixtures/browserSkeleton.ts');
    const { ScrollView } = await import('/tests/fixtures/browserSkeleton.ts');
    const scroller = document.querySelector('#scroll');
    const root = document.createElement('div'); scroller.append(root);
    const host = {
      pinHeight: '350px', entryMotion: { enterMs: 260, exitMs: 160 },
      renderItem(item, target) { const content = document.createElement('div'); content.style.height = `${item.height}px`; content.textContent = item.key; target.append(content); },
      renderRun(run, target) { target.textContent = run.key; },
    };
    const list = new RenderList(root, { host, exitMs: 160, exitBudget: { maxDwellMs: 100 }, shouldAnimateEntry: key => key !== 'base' });
    const scroll = new ScrollView({}); scroll.attach(scroller);
    const row = (key, height, rev = 1, extra = {}) => ({ kind: 'single', key, item: { kind: 'toolCall', key, height, rev, ...extra } });
    const frames = async (duration = 450) => { const samples = []; const start = performance.now(); await new Promise(resolve => { const frame = now => { samples.push({ at: now - start, height: scroller.scrollHeight, top: scroller.scrollTop }); if (now - start < duration) requestAnimationFrame(frame); else resolve(); }; requestAnimationFrame(frame); }); return samples; };
    window.fixture = { list, scroll, scroller, row, frames, root };
    list.update([row('base', 700)]);
  });
  const entrance = await page.evaluate(async () => { const f = window.fixture; f.list.update([f.row('base',700),f.row('tool',100)]); return f.frames(); });
  console.log('tool entrance range', Math.min(...entrance.map(x=>x.height)), Math.max(...entrance.map(x=>x.height)), 'top', Math.min(...entrance.map(x=>x.top)), Math.max(...entrance.map(x=>x.top)));
  if (!process.env.PIN_MOTION_BASELINE) assert.ok(Math.max(...entrance.map(x=>x.height))-Math.min(...entrance.map(x=>x.height)) <= 2, 'entry animation must not change the scroll envelope');
  const flip = await page.evaluate(async () => { const f=window.fixture; f.scroll.releaseFollow(); f.scroller.scrollTop=100; f.list.update([f.row('base',650,2),f.row('tool',100)]); const first=await f.frames(70); const visual=()=>{const row=f.root.querySelector('[data-hv-key="tool"]');return (row.querySelector('[data-hv="motion"]')??row).getBoundingClientRect().top;}; const before=visual();f.list.update([f.row('base',600,3),f.row('tool',100)]);const after=visual();return {first,before,after,samples:await f.frames()}; });
  console.log('FLIP retarget discontinuity', flip.after-flip.before);
  if (!process.env.PIN_MOTION_BASELINE) { assert.ok(Math.abs(flip.after-flip.before)<2,'retargeted FLIP must begin at its previous visual position'); assert.ok(Math.max(...flip.samples.map(x=>x.height))-Math.min(...flip.samples.map(x=>x.height))<=2,'FLIP must not animate the pin'); }
  const exit = await page.evaluate(async () => {const f=window.fixture;f.list.update([f.row('base',600,3)]);return f.frames(700)});
  console.log('tool exit range',Math.min(...exit.map(x=>x.height)),Math.max(...exit.map(x=>x.height)));
  assert.deepEqual(errors, []);
  assert.ok(exit.every((frame,index)=>!index||frame.height<=exit[index-1].height+1),'exit geometry must contract without rebounding');
  const interrupted = await page.evaluate(async () => {
    const f=window.fixture;
    f.list.update([f.row('base',600,3),f.row('interrupted',100)]);
    await f.frames(45);
    const row=f.root.querySelector('[data-hv-key="interrupted"]');
    f.list.update([f.row('base',600,3)]);
    while(row.dataset.hvState!=='leaving') await new Promise(requestAnimationFrame);
    const visual=row.querySelector('[data-hv="motion"]');
    for(const animation of visual.getAnimations()){animation.pause();animation.currentTime=0;}
    const style=getComputedStyle(visual);
    const result={expectedOpacity:Number(row.style.getPropertyValue('--hv-exit-content-opacity')),opacity:Number(style.opacity),expectedTransform:row.style.getPropertyValue('--hv-exit-content-transform'),transform:style.transform};
    await f.frames(400);return result;
  });
  assert.ok(interrupted.expectedOpacity>0&&interrupted.expectedOpacity<1,'exit must interrupt an actual unfinished entrance');
  assert.ok(Math.abs(interrupted.opacity-interrupted.expectedOpacity)<.01,'interrupted entrance must preserve opacity');
  assert.equal(interrupted.transform,interrupted.expectedTransform,'interrupted entrance must preserve visual displacement');
  await page.evaluate(()=>{window.fixture.list.dispose();window.fixture.scroll.dispose()});
  const pooled = await page.evaluate(async () => {
    const f=window.fixture; f.scroller.replaceChildren();
    const { ConversationView }=await import('/tests/fixtures/browserSkeleton.ts');
    const { ConversationStore }=await import('/tests/fixtures/browserSkeleton.ts');
    const store=new ConversationStore('pooled');
    const host={pinHeight:'350px',entryMotion:{enterMs:260,exitMs:160},renderItem(item,target){const c=document.createElement('div');c.style.height=`${item.height??0}px`;c.textContent=item.key;target.append(c);},renderRun(run,target,edge){target.textContent=edge;},renderFold(group,target){target.textContent='Tools';}};
    const base={key:'history',kind:'answer',height:700,rev:1};
    const run={key:'run',kind:'run',runId:'run',terminal:false,rev:1};
    const tool=(key,terminal=false)=>({key,kind:'toolCall',height:100,runKey:'run',cluster:'process',gate:2,terminal,rev:1});
    const view=new ConversationView({store,host,scroll:{}});const dispose=view.mount(f.scroller);
    store.reconcile([base,run],{presentation:'restore'});await Promise.resolve();await f.frames(300);
    store.reconcile([base,run,tool('tool-one')]);await Promise.resolve();const enter=await f.frames();
    store.reconcile([base,run,tool('tool-one'),tool('tool-two')]);await Promise.resolve();const second=await f.frames();
    view.scrollToKey('history');f.scroller.scrollTop=100;
    store.reconcile([base,run,tool('tool-one',true),tool('tool-two',true)]);await Promise.resolve();const group=await f.frames(700);
    const answer={key:'answer',kind:'answer',height:900,runKey:'run',rev:1};
    store.reconcile([base,run,tool('tool-one',true),tool('tool-two',true),answer]);await Promise.resolve();await f.frames(450);
    const row=view.root.querySelector('[data-hv="entry-row"][data-hv-key="answer"]');
    const answerHeight=row.getBoundingClientRect().height;
    // Measure the reachable space below the actual answer, rather than hiding a pseudo-element
    // and relying on ancestor overflow invalidation to shrink a cached scrollHeight.
    const measureClearance=()=>f.scroller.scrollHeight-(row.getBoundingClientRect().bottom-f.scroller.getBoundingClientRect().top+f.scroller.scrollTop);
    const defaultTail=parseFloat(getComputedStyle(f.scroller).getPropertyValue('--answer-tail-clearance'));
    const bottomInset=parseFloat(getComputedStyle(f.scroller).getPropertyValue('--timeline-bottom-inset'));
    const defaultPinHeight=parseFloat(getComputedStyle(row,'::after').height);
    const defaultClearance=measureClearance();
    // Exercise the host's declared clearance option as well as the product default.
    f.scroller.style.setProperty('--answer-tail-clearance','150px');
    await new Promise(requestAnimationFrame);
    const largeClearance=measureClearance();
    f.scroller.scrollTop=f.scroller.scrollHeight;
    const reachableClearance=f.scroller.getBoundingClientRect().top+f.scroller.clientHeight-row.getBoundingClientRect().bottom;
    store.reconcile([base,{...run,terminal:true,rev:2},{...answer,pin:true,rev:2}]);await Promise.resolve();await f.frames(600);
    const final=view.root.querySelector('[data-hv="entry-row"][data-hv-key="answer"]');
    const footer=view.root.querySelector('[data-hv="run-block-foot"]');
    const gap=footer.getBoundingClientRect().top-final.getBoundingClientRect().bottom;
    const result={enter,second,group,defaultTail,bottomInset,defaultPinHeight,defaultClearance,largeClearance,reachableClearance,answerHeight,finalHeight:final.getBoundingClientRect().height,gap,manualTop:f.scroller.scrollTop};dispose();return result;
  });
  const span = frames => Math.max(...frames.map(x=>x.height))-Math.min(...frames.map(x=>x.height));
  console.log('pooled tool entrance spans',span(pooled.enter),span(pooled.second),'group heights',pooled.group.map(x=>x.height).filter((h,i,a)=>!i||h!==a[i-1]),'default answer clearance',pooled.defaultClearance,'large answer clearance',pooled.largeClearance,'reachable clearance',pooled.reachableClearance,'footer gap',pooled.gap);
  assert.ok(span(pooled.enter)<=2 && span(pooled.second)<=2,'pool and run entries must not animate the scroll envelope');
  assert.ok(pooled.group.every((frame,index)=>!index||frame.height<=pooled.group[index-1].height+1),'grouping must contract without a delayed pin rebound');
  assert.ok(pooled.group.every(frame=>Math.abs(frame.top-100)<2),'tool grouping must preserve a manual reader');
  assert.equal(pooled.defaultTail,24,'product answer clearance defaults to 24px');
  assert.equal(pooled.defaultPinHeight,pooled.defaultTail+pooled.bottomInset,'answer reserve includes the timeline bottom inset');
  assert.ok(pooled.defaultClearance>=pooled.defaultPinHeight-1 && pooled.defaultClearance<=pooled.defaultPinHeight+2,'default clearance extends the actual scroll range without an oversized gap');
  assert.ok(pooled.largeClearance>=150+pooled.bottomInset-1,'the declared host clearance extends the actual scroll range');
  assert.ok(pooled.reachableClearance>=120,'long answers retain their configured bottom clearance when scrolled to the end');
  assert.equal(pooled.answerHeight,pooled.finalHeight,'final answer transfer preserves content height');
  assert.ok(pooled.gap>=0&&pooled.gap<35,'footer stays adjacent to the answer');
  console.log('PASS pin motion geometry');
} finally { await browser.close(); }
