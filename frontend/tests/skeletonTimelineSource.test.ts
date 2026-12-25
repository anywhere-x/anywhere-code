import assert from 'node:assert/strict';
import test from 'node:test';
import { createRenderer, defineComponent, ref, nextTick } from 'vue';
import type { ObservationSnapshot } from '@anywhere-x/engine-sdk/browser';
import { useSkeletonTimeline, type SkeletonTimelineOptions } from '../src/composables/useSkeletonTimeline';
import { observationOpening } from './fixtures/sessionObservation.mjs';
import { setLocale, useLocale } from '../src/composables/useLocale';

const item = (key: string, kind: string, fields: Record<string, unknown>, runId = 'r') => ({
  item_id: key, kind, run_id: runId, rev: 1, seq: 1, idx: 0, step: 0, ...fields,
});
type Item = ReturnType<typeof item>;
type Target = { session_id: string; agent_id: string };
const forAgent = (target: Target, entry: Item) => ({ ...entry, agent_id: target.agent_id });
const opening = (target: Target, entries: Item[], before: string | null = null, runId?: string) =>
  observationOpening(target.session_id, target.agent_id, {
    items: entries.map(entry => forAgent(target, entry)), before, runId,
  });
const detail = (target: Target, run: Item, ...entries: Item[]) => ({
  run: forAgent(target, run), items: entries.map(entry => forAgent(target, entry)),
});
const tool = (id: string, runId = 'r') => item(id, 'tool.ended', { name: 'Bash', outcome: 'completed' }, runId);
const run = item('r','run',{outcome:'failed',started_at:1,ended_at:2});
const json = (value: unknown,status=200) => new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
function mount(sid=ref('s1'),aid=ref('main'),expandedRunIds = new Set<string>(), options: SkeletonTimelineOptions = {}) {
  const renderer = createRenderer<any, any>({createElement:()=>({}),createText:()=>({}),createComment:()=>({}),setText(){},setElementText(){},patchProp(){},insert(){},remove(){},parentNode:()=>null,nextSibling:()=>null});
  let source!: ReturnType<typeof useSkeletonTimeline>;
  const app = renderer.createApp(defineComponent({setup(){source=useSkeletonTimeline(sid,aid,{expandedRunIds:()=>[...expandedRunIds],...options});return()=>null;}}));
  app.mount({});return {source,sid,aid,unmount:()=>app.unmount()};
}

test('会话观察只建立一条订阅，回退重读替换时间线，按详情回执确认 Run 完整性', async () => {
  const original = globalThis.fetch;
  const requests: Array<{ path: string; query: Record<string, unknown> }> = [];
  const channels = new Map<string, (name: string, payload: unknown, id?: string) => void>();
  const closed = new Set<string>();
  const observationAgent = {
    agent_id: 'main', rev: 5, status: 'idle', suspended: false, stage: null, tool_sources: [],
    inherited_subagents: [], context_usage: null,
    last_outcome: 'completed',
    last_completed: { run_id: 'r', outcome: 'completed', ended_at: 2 },
  };
  const snapshot = {
    session_id: 's1', lifecycle: 'active', activity: 'idle', main_agent_id: 'main', agent_id: 'main',
    agents: [observationAgent], queued_inputs: [], pending_blocks: [],
    rev: observationAgent.rev, subagents: [], subagents_rev: 0,
  };
  const oldRun = {
    item_id: 'r', agent_id: 'main', kind: 'run', rev: 8, seq: 1, idx: 0,
    run_id: 'r', outcome: 'completed', started_at: 1, ended_at: 2,
  };
  let reopened = false;
  globalThis.fetch = (async (input, init) => {
    const path = String(input);
    const query = JSON.parse(String(init?.body));
    requests.push({ path, query });
    if (path === '/api/sessions/timeline/read' && query.run_id !== undefined) {
      assert.deepEqual(query, { session_id: 's1', agent_id: 'main', run_id: 'r' });
      return json({
        run: oldRun,
        items: [{
          item_id: 'answer', agent_id: 'main', kind: 'assistant_message',
          rev: 7, seq: 2, idx: 0, run_id: 'r', step: 0, text: '已提交回答',
        }],
      });
    }
    if (path.endsWith('/timeline/read')) return json({
      snapshot: reopened ? { ...snapshot, rev: 14 } : snapshot,
      before: null, observation_cursor: reopened ? 'after-reset' : 'initial',
      items: [reopened
        ? { item_id: 'new-run', run_id: 'new-run', agent_id: 'main', kind: 'run', rev: 9, seq: 9, idx: 0 }
        : oldRun],
    });
    if (path.endsWith('/updates/subscribe')) {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          channels.set(query.observation_cursor, (name, payload, id) => {
            const wire = `${id ? `id: ${id}\n` : ''}event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
            controller.enqueue(encoder.encode(wire));
          });
        },
        cancel() { closed.add(query.observation_cursor); },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    assert.fail(`Unexpected request ${path}`);
  }) as typeof fetch;
  const statusUpdates: Array<{ sessionId: string; agentId: string; agent: unknown }> = [];
  const statusSnapshots: Array<ObservationSnapshot | undefined> = [];
  const originalLocale = useLocale().localePreference.value;
  setLocale('zh-CN');
  const mounted = mount(ref('s1'), ref('main'), new Set(), {
    onStatus: (sessionId, agentId, docs) => {
      statusUpdates.push({ sessionId, agentId, agent: docs.agent });
      statusSnapshots.push(docs.snapshot);
    },
  });
  try {
    await until(() => channels.has('initial') && !mounted.source.loading.value);
    assert.deepEqual(requests.map(({ path }) => path), ['/api/sessions/timeline/read', '/api/sessions/updates/subscribe']);
    assert.equal(mounted.source.session.loaded.value, true);
    assert.equal(mounted.source.session.historyStartSeq.value, 1);
    assert.equal(mounted.source.session.connected.value, false);
    channels.get('initial')!('live_snapshot', { items: [] });
    await until(() => mounted.source.session.connected.value);
    assert.equal(mounted.source.agent.value?.rev, 5);
    assert.deepEqual(statusUpdates, [{
      sessionId: 's1', agentId: 'main',
      agent: { rev: 5, status: 'idle', run_id: null, suspended: false, metadata: null, last_outcome: 'completed', last_completed: observationAgent.last_completed },
    }]);
    assert.deepEqual(statusSnapshots[0], snapshot);
    assert.deepEqual(mounted.source.session.visibleCompletion.value, { sessionId: 's1', agentId: 'main', runId: 'r', rev: 5 });
    assert.equal(mounted.source.store.state.nodes.find(node => node.key === 'r')?.loadState, 'summary');
    await mounted.source.expandRun('r');
    assert.equal(mounted.source.store.state.nodes.find(node => node.key === 'r')?.loadState, 'complete');
    assert.ok(mounted.source.store.state.nodes.some(node => node.key === 'answer'));
    assert.ok(mounted.source.session.loadedRunIds.value.has('r'));

    const publish = channels.get('initial')!;
    const { last_outcome: _lastOutcome, ...runningAgent } = observationAgent;
    const activeSnapshot = { ...snapshot, rev: 10, activity: 'running', agents: [{ ...runningAgent, rev: 6, status: 'running', suspended: true, run_id: 'active' }] };
    publish('update', {
      snapshot: activeSnapshot,
      upsert_items: [{ item_id: 'active', run_id: 'active', agent_id: 'main', kind: 'run', rev: 10, seq: 10, idx: 0 }],
    }, 'active-run');
    publish('live', {
      agent_id: 'main', rev: 1, op: { put: { item: {
        item_id: 'preview', agent_id: 'main', kind: 'assistant_text', run_id: 'active', step: 0,
        started_at: 3, text: '生成中',
      } } },
    });
    await until(() => mounted.source.store.state.nodes.some(node => node.key === 'preview' && node.streaming === true));
    publish('update', {
      upsert_items: [{
        item_id: 'committed-answer', agent_id: 'main', kind: 'assistant_message', run_id: 'active',
        rev: 11, seq: 11, idx: 0, step: 0, text: '已持久化', replaces: ['preview'],
      }],
    }, 'answer-received');
    await until(() => mounted.source.store.state.nodes.some(node => node.key === 'committed-answer'));
    assert.equal(mounted.source.store.state.nodes.some(node => node.key === 'preview'), false);
    assert.equal(mounted.source.agent.value?.runId, 'active');
    assert.equal(mounted.source.agent.value?.rev, 6);
    assert.equal(mounted.source.agent.value?.suspended, true);
    assert.deepEqual(statusUpdates[1], {
      sessionId: 's1', agentId: 'main',
      agent: { rev: 6, status: 'running', run_id: 'active', suspended: true, metadata: null, last_outcome: null, last_completed: observationAgent.last_completed },
    });
    assert.equal(statusUpdates.length, 2);

    publish('closed', { reason: 'stream_unavailable' });
    await until(() => !mounted.source.session.connected.value);
    assert.equal(mounted.source.session.disconnected.value, false);
    assert.equal(mounted.source.session.loaded.value, true);
    await until(() => channels.has('answer-received'));
    assert.equal(mounted.source.session.connected.value, false);
    const resumed = channels.get('answer-received')!;
    resumed('live_snapshot', { items: [] });
    await until(() => mounted.source.session.connected.value);
    resumed('live', {
      agent_id: 'main', rev: 2, op: { put: { item: {
        item_id: 'bash-preview', agent_id: 'main', kind: 'tool_call', run_id: 'active', step: 1,
        started_at: 3, call_id: 'bash-call', name: 'Bash', title: 'Run Command', arguments: '',
      } } },
    });
    await until(() => mounted.source.store.state.nodes.some(node => node.key === 'bash-preview'));
    assert.equal(mounted.source.store.state.nodes.find(node => node.key === 'bash-preview')?.title, '执行命令');

    // An authoritative preview replacement can arrive without reconnecting.
    let restored = false;
    const unsubscribe = mounted.source.store.subscribe((_conversation, change) => {
      if (change.restored?.includes('recovered-preview')) restored = true;
    });
    try {
      resumed('live_snapshot', { items: [{
        item_id: 'recovered-preview', agent_id: 'main', kind: 'tool_call', run_id: 'active', step: 1,
        started_at: 4, call_id: 'recovered-call', name: 'Bash', arguments: '',
      }] });
      await until(() => mounted.source.store.state.nodes.some(node => node.key === 'recovered-preview'));
      assert.equal(restored, true, 'preview repair lands silently on an already connected stream');
      assert.equal(mounted.source.session.connected.value, true);
    } finally {
      unsubscribe();
    }

    const child = {
      agent_id: 'child', name: 'reviewer', label: null, status: 'running', run_id: 'child-run',
      last_title: null, last_outcome: null, suspended: true, parent_call_id: 'dispatch',
      started_at: 4, finished_at: null, dispatch_run: null, last_reason: null, result_preview: '',
    };
    const question = {
      agent_id: 'child', block_id: 'question', kind: 'wait', call_id: 'ask', run_id: 'child-run', deadline: null,
      block: { kind: 'question', payload: {} },
    };
    const childSnapshot = { ...activeSnapshot, rev: 12, subagents: [child], subagents_rev: 12, pending_blocks: [question] };
    resumed('update', { snapshot: childSnapshot }, 'child-waiting');
    await until(() => mounted.source.session.pending.value.some(block => block.blockId === 'question'));
    assert.deepEqual(statusUpdates[2], statusUpdates[1]);
    assert.deepEqual(statusSnapshots[2], childSnapshot);
    assert.equal(mounted.source.agent.value?.rev, 6);

    const answeredSnapshot = { ...childSnapshot, rev: 13, pending_blocks: [] };
    resumed('update', { snapshot: answeredSnapshot }, 'child-answered');
    await until(() => mounted.source.session.pending.value.length === 0);
    assert.deepEqual(statusUpdates[3], statusUpdates[1]);
    assert.deepEqual(statusSnapshots[3], answeredSnapshot);

    reopened = true;
    resumed('reset', { reason: 'history_changed' });
    await until(() => channels.has('after-reset'));
    assert.equal(mounted.source.session.historyStartSeq.value, 9);
    assert.equal(mounted.source.session.connected.value, false);
    assert.deepEqual(mounted.source.store.state.nodes.map(node => node.key), ['new-run']);
    assert.equal(mounted.source.session.loadedRunIds.value.size, 0);
    assert.deepEqual(statusSnapshots.map(snapshot => snapshot?.rev), [5, 10, 12, 13, 14]);
    assert.ok(closed.has('initial'), '续接先关闭原订阅');
    assert.ok(closed.has('answer-received'), '回退先关闭原订阅，再读取新首屏');
    assert.deepEqual(requests.filter(({ path }) => path.endsWith('/updates/subscribe')).map(({ query }) => query.observation_cursor),
      ['initial', 'answer-received', 'after-reset']);

    channels.get('after-reset')!('closed', { reason: 'access_revoked' });
    await until(() => mounted.source.session.disconnected.value);
    assert.equal(mounted.source.session.connected.value, false);
    assert.equal(mounted.source.session.readError.value?.code, 'STREAM_ACCESS_REVOKED');
    assert.equal(mounted.source.session.readError.value?.retryable, false);
    assert.ok(closed.has('after-reset'));
  } finally {
    mounted.unmount();
    setLocale(originalLocale);
    globalThis.fetch = original;
  }
});
test("子代理分页游标失效时重开同一代理并关闭旧订阅", async () => {
  const original = globalThis.fetch;
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const closed = new Set<string>();
  let openings = 0;
  globalThis.fetch = (async (input, init) => {
    const path = String(input);
    const body = JSON.parse(String(init?.body));
    calls.push({ path, body });
    if (path.endsWith("/updates/subscribe")) {
      return new Response(new ReadableStream({
        cancel() { closed.add(body.observation_cursor); },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    if (body.before) return json({ reset: { reason: "history_changed" } });
    openings += 1;
    return json({
      snapshot: {
        session_id: "s1", main_agent_id: "main", agent_id: "child",
        lifecycle: "active", activity: "idle",
        agents: [{ agent_id: "child", rev: openings, status: "idle", suspended: false, stage: null,
          tool_sources: [], inherited_subagents: [], context_usage: null }],
        rev: openings, queued_inputs: [], pending_blocks: [], subagents: [], subagents_rev: 0,
      },
      items: [{ item_id: `answer-${openings}`, agent_id: "child", kind: "assistant_message", rev: openings }],
      before: openings === 1 ? "older" : null,
      observation_cursor: `opening-${openings}`,
    });
  }) as typeof fetch;
  const mounted = mount(ref("s1"), ref("child"));
  try {
    await until(() => calls.some(call => call.body.observation_cursor === "opening-1"));
    await mounted.source.loadOlder();
    await until(() => calls.some(call => call.body.observation_cursor === "opening-2"));
    assert.ok(closed.has("opening-1"));
    assert.ok(calls.every(call => call.body.agent_id === "child"));
    assert.equal(calls.filter(call => call.body.before === "older").length, 1);
    assert.equal(mounted.source.agent.value?.rev, 2);
    assert.equal(mounted.source.session.hasMore.value, false);
  } finally {
    mounted.unmount();
    globalThis.fetch = original;
  }
});

async function until(done:()=>boolean) {const deadline=Date.now()+2000;while(!done()){assert.ok(Date.now()<deadline,'source must settle');await new Promise(resolve=>setTimeout(resolve,2));await nextTick();}}
test('首屏完整 Run、历史分页和详情各自接续，回退后丢弃迟到详情', async () => {
  const originalFetch = globalThis.fetch;
  const queries: Record<string, unknown>[] = [];
  const cursors: string[] = [];
  const channels = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const olderPage = Promise.withResolvers<void>();
  const olderDetail = Promise.withResolvers<void>();
  const staleDetail = Promise.withResolvers<void>();
  const ended = (id: string, seq: number) => item(id, 'run', {
    seq, rev: seq + 4, outcome: 'completed', started_at: seq, ended_at: seq + 4,
  }, id);
  const recent = ended('recent', 40);
  const empty = ended('empty', 50);
  const older = ended('older', 20);
  const stale = ended('other-older', 10);
  const input = item('older-input', 'input', {
    seq: 21, rev: 21, request_id: 'older-trigger', input: { kind: 'message', text: '原始输入' },
  }, 'older');
  const answer = item('older-answer', 'assistant_message', { seq: 22, rev: 22, text: '早期回答' }, 'older');
  const recentProcess = { ...tool('recent-tool', 'recent'), seq: 42, rev: 42 };
  const olderProcess = { ...tool('older-tool', 'older'), seq: 23, rev: 23 };
  const lateProcess = { ...tool('late-tool', 'other-older'), seq: 12, rev: 12 };
  let rewound = false;
  let staleReads = 0;
  globalThis.fetch = (async (url, init) => {
    const query = JSON.parse(String(init?.body));
    if (String(url).endsWith('/updates/subscribe')) {
      const cursor = query.observation_cursor;
      cursors.push(cursor);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { channels.set(cursor, controller); },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    assert.equal(url, '/api/sessions/timeline/read');
    queries.push(query);
    if (query.before === 'older-page') {
      await olderPage.promise;
      return json({ items: [stale, older, input].map(entry => forAgent(query, entry)), before: null });
    }
    if (query.run_id === 'older') {
      await olderDetail.promise;
      return json(detail(query, older, input, answer, olderProcess));
    }
    if (query.run_id === 'other-older') {
      if (++staleReads === 1) {
        await staleDetail.promise;
        return json(detail(query, stale, lateProcess));
      }
      return json(detail(query, stale));
    }
    assert.equal(query.run_id, undefined, '完整 Run 无需单独读取');
    return json(rewound
      ? { ...opening(query, [stale]), observation_cursor: 'rewound-cursor' }
      : { ...opening(query, [recent, recentProcess, empty], 'older-page'), complete_run_ids: ['recent', 'empty'] });
  }) as typeof fetch;
  const mounted = mount();
  const node = (key: string) => mounted.source.store.state.nodes.find(entry => entry.key === key);
  const emit = (cursor: string, wire: string) => channels.get(cursor)!.enqueue(new TextEncoder().encode(wire));
  const detailReads = () => queries.flatMap(query => query.run_id ? [query.run_id] : []);
  try {
    const firstCursor = 'fixture-s1-1';
    await until(() => channels.has(firstCursor) && !mounted.source.loading.value);
    assert.ok(Number(queries[0].expand_recent) >= 2);
    assert.equal(node('recent')?.loadState, 'complete');
    assert.equal(node('empty')?.loadState, 'complete');
    assert.ok(node('recent-tool'));
    await mounted.source.expandRun('recent');
    await mounted.source.expandRun('empty');
    assert.deepEqual(detailReads(), []);

    const page = mounted.source.loadOlder();
    await until(() => queries.some(query => query.before === 'older-page'));
    emit(firstCursor, 'event: update\nid: while-paging\ndata: {"upsert_items":[]}\n\n');
    olderPage.resolve();
    await page;
    assert.equal(node('older')?.loadState, 'summary');
    assert.equal(node('older-input')?.text, '原始输入');
    assert.equal(node('older-answer'), undefined, '回答后仍有过程，摘要留到详情再显示');

    const first = mounted.source.expandRun('older');
    const duplicate = mounted.source.expandRun('older');
    await until(() => detailReads().length === 1);
    assert.deepEqual(cursors, [firstCursor]);
    emit(firstCursor, 'event: update\nid: while-expanding\ndata: {"upsert_items":[]}\n\n');
    olderDetail.resolve();
    await Promise.all([first, duplicate]);
    assert.equal(node('older')?.loadState, 'complete');
    assert.equal(node('older-answer')?.text, '早期回答');
    assert.ok(node('older-tool'));
    await mounted.source.expandRun('older');
    assert.deepEqual(detailReads(), ['older']);

    const outdated = mounted.source.expandRun('other-older');
    await until(() => staleReads === 1);
    emit(firstCursor, 'event: closed\ndata: {"reason":"stream_unavailable"}\n\n');
    await until(() => channels.has('while-expanding'));
    rewound = true;
    emit('while-expanding', 'event: reset\ndata: {"reason":"history_changed"}\n\n');
    await until(() => channels.has('rewound-cursor'));
    staleDetail.resolve();
    await outdated;
    assert.deepEqual(cursors, [firstCursor, 'while-expanding', 'rewound-cursor']);
    assert.equal(node('older'), undefined);
    assert.equal(node('late-tool'), undefined);
    assert.equal(node('other-older')?.loadState, 'summary');
    await mounted.source.expandRun('other-older');
    assert.equal(staleReads, 2);
    assert.equal(node('other-older')?.loadState, 'complete');
    assert.equal(node('late-tool'), undefined);
  } finally {
    mounted.unmount();
    olderPage.resolve();
    olderDetail.resolve();
    staleDetail.resolve();
    globalThis.fetch = originalFetch;
  }
});

function stream(init?:RequestInit) {
  return new Response(new ReadableStream({start(controller){init?.signal?.addEventListener('abort',()=>{try{controller.close();}catch{}},{once:true});}}),{headers:{'Content-Type':'text/event-stream'}});
}

test('source装配层补读失败后可健康重试，并发去重及成功后不重拉',async()=>{
 const original=globalThis.fetch;let details=0;let healthy=false;let release!:()=>void;let gate:Promise<void>|null=null;
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));if(!query.run_id)return json(opening(query, [run]));
  details++;if(!healthy)return json({error:{code:'ENGINE_UNAVAILABLE',message:'暂时不可用'}},503);
  if(gate)await gate;
  return json(detail(query, run, tool('tool')));
 }) as typeof fetch;
 const mounted=mount();
 try{
  await until(()=>!mounted.source.loading.value);
  const failedA=mounted.source.expandRun('r');const failedB=mounted.source.expandRun('r');
  await failedA;await failedB;
  assert.equal(details, 1, '并发展开共用同一次失败的详情读取');
  assert.equal(mounted.source.store.state.nodes.length,1);
  healthy=true;gate=new Promise(resolve=>release=resolve);
  const first=mounted.source.expandRun('r');await until(()=>details===2);
  const duplicate = mounted.source.expandRun('r');
  assert.equal(details, 2);
  release();await Promise.all([first, duplicate]);
  assert.ok(mounted.source.store.state.nodes.some(node=>node.key==='tool'));
  assert.equal(mounted.source.error.value,null);
  await mounted.source.expandRun('r');assert.equal(details,2);
 }finally{mounted.unmount();globalThis.fetch=original;}
});

test('source身份切换使在途旧详情失效，同run新身份仍能补读',async()=>{
 const original=globalThis.fetch;let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);let oldPending=false;
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));if(!query.run_id)return json(opening(query, [run]));
  if(query.session_id==='s1'&&query.agent_id==='main'){oldPending=true;await gate;return json(detail(query, run, tool('old-tool')));}
  return json(detail(query, run, tool(`${query.session_id}:${query.agent_id}`)));
 }) as typeof fetch;
 const mounted=mount();
 try{
  await until(()=>!mounted.source.loading.value);void mounted.source.expandRun('r');
  await until(()=>oldPending);mounted.aid.value='child';await nextTick();
  await until(()=>!mounted.source.loading.value);void mounted.source.expandRun('r');
  await until(()=>mounted.source.store.state.nodes.some(node=>node.key==='s1:child'));
  release();await new Promise(resolve=>setTimeout(resolve,5));assert.equal(mounted.source.store.state.nodes.some(node=>node.key==='old-tool'),false);
  mounted.sid.value='s2';await nextTick();
  await until(()=>!mounted.source.loading.value);void mounted.source.expandRun('r');
  await until(()=>mounted.source.store.state.nodes.some(node=>node.key==='s2:child'));
  assert.equal(mounted.source.store.state.nodes.some(node=>node.key==='s1:child'),false);
 }finally{release();mounted.unmount();globalThis.fetch=original;}
});

test('source旧身份详情结束不会释放新身份同run的在途去重锁',async()=>{
 const original=globalThis.fetch;let releaseMain!:()=>void,releaseChild!:()=>void;let mainCount=0,childCount=0;
 const mainGate=new Promise<void>(resolve=>releaseMain=resolve),childGate=new Promise<void>(resolve=>releaseChild=resolve);
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));if(!query.run_id)return json(opening(query, [run]));
  if(query.agent_id==='main'){mainCount++;await mainGate;}
  else{childCount++;await childGate;}
  return json(detail(query, run, tool(`${query.agent_id}-tool`)));
 }) as typeof fetch;
 const mounted=mount();
 try{
  await until(()=>!mounted.source.loading.value);void mounted.source.expandRun('r');
  await until(()=>mainCount===1);mounted.aid.value='child';await nextTick();
  await until(()=>!mounted.source.loading.value);void mounted.source.expandRun('r');
  await until(()=>childCount===1);
  releaseMain();await new Promise(resolve=>setTimeout(resolve,5));await nextTick();
  const duplicate=mounted.source.expandRun('r');
  await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(childCount,1,'旧main finally不能删除child仍持有的同run锁');
  releaseChild();await duplicate;await until(()=>mounted.source.store.state.nodes.some(node=>node.key==='child-tool'));
  assert.equal(mounted.source.store.state.nodes.some(node=>node.key==='main-tool'),false);
  await mounted.source.expandRun('r');assert.equal(childCount,1);
 }finally{releaseMain();releaseChild();mounted.unmount();globalThis.fetch=original;}
});

for (const missing of ['agent','session'] as const) {
 test(`source切换到缺${missing}的身份先取消旧流和详情并清facts，迟到旧帧不可污染再恢复`,async()=>{
  const original=globalThis.fetch;
  const active=new Map<string,{signal:AbortSignal;send:(data:unknown)=>void}>();
  let release!:()=>void,detailSignal:AbortSignal|undefined,detailStarted=false;
  const detailGate=new Promise<void>(resolve=>release=resolve);
  const calls:Array<{session_id:string;agent_id:string;run_id?:string}>=[];
  globalThis.fetch=(async(input,init)=>{
   const query=JSON.parse(String(init?.body));calls.push(query);
   if(String(input).endsWith('/updates/subscribe')) {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({start(controller){
     controller.enqueue(encoder.encode('event: live_snapshot\ndata: {"items":[]}\n\n'));
     active.set(query.session_id,{signal:init!.signal!,send:data=>controller.enqueue(encoder.encode(`id: ${crypto.randomUUID()}\nevent: update\ndata: ${JSON.stringify(data)}\n\n`))});
    }});
    const reader = body.getReader();
    const response = new Response(null,{headers:{'Content-Type':'text/event-stream'}});
    // Simulate a transport whose in-flight read completes after reader.cancel():
    // the SDK must still discard it by generation, without weakening real cancellation.
    Object.defineProperty(response,'body',{value:{getReader:()=>({read:()=>reader.read(),cancel:async()=>{}})}});
    return response;
   }
   if(query.run_id){
    if(query.session_id==='s1'){detailStarted=true;detailSignal=init?.signal??undefined;await detailGate;}
    return json(detail(query, run, tool(query.session_id === 's1' ? 'old-detail' : 'new-detail')));
   }
   return json(opening(query, [run]));
  }) as typeof fetch;
  const mounted=mount();
  try{
   await until(()=>active.has('s1')&&!mounted.source.loading.value);void mounted.source.expandRun('r');
   await until(()=>active.has('s1')&&detailStarted);
   const old=active.get('s1')!;
   const oldTarget = { session_id: 's1', agent_id: 'main' };
   const oldSnapshot = opening(oldTarget, [], null, 'active').snapshot;
   old.send({ snapshot: {
    ...oldSnapshot,
    rev: 2,
    agents: oldSnapshot.agents.map(agent => ({ ...agent, rev: 2, last_title: 'old agent' })),
    queued_inputs: [{ arrival: 1, kind: 'user_message', title: '', content: 'old inbox', request_id: 'old-request' }],
   } });
   await until(() => mounted.source.agent.value?.lastTitle === 'old agent');
   assert.ok(mounted.source.store.state.nodes.some(node => node.key === 'inbox:1'));
   if(missing==='agent'){mounted.sid.value='s2';mounted.aid.value='';}else mounted.sid.value='';
   await nextTick();
   old.send({ upsert_items: [forAgent(oldTarget, tool('old-session-tool'))] });
   release();await nextTick();await new Promise(resolve=>setTimeout(resolve,5));
   assert.equal(old.signal.aborted,true,'invalid identity must abort the previous SSE source');
   assert.equal(detailSignal?.aborted,true,'invalid identity must cancel pending detail HTTP');
   assert.deepEqual(mounted.source.store.state.nodes,[]);
   assert.equal(mounted.source.agent.value,null);
   assert.equal(mounted.source.loading.value,false);
   assert.equal(calls.some(call=>call.session_id==='s2'||call.session_id===''),false);
   mounted.sid.value='s2';mounted.aid.value='new-agent';await nextTick();
   await until(()=>active.has('s2'));
   active.get('s2')!.send({ upsert_items: [
    forAgent({ session_id: 's2', agent_id: 'new-agent' }, tool('new-session-tool')),
   ] });
   await until(()=>mounted.source.store.state.nodes.some(node=>node.key==='new-session-tool'));
   assert.equal(mounted.source.store.state.nodes.some(node=>node.key.startsWith('old-')||node.key==='inbox:1'),false);
   assert.ok(calls.filter(call=>call.session_id==='s2').every(call=>call.agent_id==='new-agent'));
  }finally{release();mounted.unmount();globalThis.fetch=original;}
 });
}

test('source显式已展开旧run不受首屏直出限额影响，刷新继续补回过程',async()=>{
 const original=globalThis.fetch;const reads=new Map<string,number>();
 const runs=Array.from({length:12},(_,i)=>({...item(`r${i}`,'run',{outcome:'completed',started_at:i+1,ended_at:i+2},`r${i}`),seq:i*10+1}));
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));
  if(!query.run_id)return json(opening(query, runs));
  const id=query.run_id;reads.set(id,(reads.get(id)??0)+1);
  const target = runs.find(run => run.item_id === id)!;
  return json(detail(query, target, { ...tool(`${id}-process`, id), seq: target.seq + 4 }));
 }) as typeof fetch;
 const mounted=mount(ref('many'),ref('main'),new Set(['r0']));
 try{
  await until(()=>!mounted.source.loading.value);
  assert.equal(reads.get('r0'),1,'显式打开的旧run必须在首屏直出范围外仍补读');
  assert.equal(reads.has('r1'),false,'未打开的旧run继续按需读取');
  await mounted.source.refresh();assert.equal(reads.get('r0'),2);
  assert.equal(mounted.source.store.state.nodes.find(node=>node.key==='r0')?.loadState,'complete');
  assert.ok(mounted.source.store.state.nodes.some(node=>node.key==='r0-process'));
 }finally{mounted.unmount();globalThis.fetch=original;}
});
test('source翻页重新遇到明确已展开的旧run时自动补过程，其余旧摘要不预取',async()=>{
 const original=globalThis.fetch;const reads:string[]=[];
 const latest={...item('latest','run',{outcome:'completed'},'latest'),seq:20},older=item('older','run',{outcome:'completed'},'older');
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));
  if(query.run_id){
   reads.push(query.run_id);
   return json(detail(query, query.run_id === 'older' ? older : latest, tool(`${query.run_id}-process`, query.run_id)));
  }
  return query.before?json({ items: [forAgent(query, older)], before: null }):json(opening(query, [latest], 'older-page'));
 }) as typeof fetch;
 const mounted=mount(ref('paging'),ref('main'),new Set(['older']));
 try{
  await until(()=>!mounted.source.loading.value);
  await mounted.source.expandRun('latest');
  assert.deepEqual(reads,['latest']);
  await mounted.source.loadOlder();assert.deepEqual(reads,['latest','older']);
  assert.equal(mounted.source.store.state.nodes.find(node=>node.key==='older')?.loadState,'complete');
 }finally{mounted.unmount();globalThis.fetch=original;}
});

test('source首屏和刷新失败保留明确错误，重试成功才清除并补读',async()=>{
 const original=globalThis.fetch;let healthy=false;let pageReads=0;
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));
  if(query.run_id)return json(detail(query, run, tool('recovered-tool')));
  pageReads++;
  if(!healthy)return json({error:{code:'ENGINE_UNAVAILABLE',message:'历史暂时不可用',retryable:true}},503);
  return json(opening(query, [run]));
 }) as typeof fetch;
 const mounted=mount();
 try{
  await mounted.source.refresh();
  assert.equal(mounted.source.loading.value,false);
  assert.equal(mounted.source.error.value,'历史暂时不可用','503不能被首屏装配清成成功空页');
  assert.deepEqual(mounted.source.store.state.nodes,[]);
  healthy=true;await mounted.source.refresh();
  assert.equal(mounted.source.error.value,null);
  await mounted.source.expandRun('r');
  assert.ok(mounted.source.store.state.nodes.some(node=>node.key==='recovered-tool'));
  healthy=false;await mounted.source.refresh();
  assert.equal(mounted.source.error.value,'历史暂时不可用','刷新失败不能清掉读取出口报告的错误');
  healthy=true;await mounted.source.refresh();
  assert.equal(mounted.source.error.value,null);
  await mounted.source.expandRun('r');
  assert.ok(mounted.source.store.state.nodes.some(node=>node.key==='recovered-tool'));
  assert.equal(pageReads,4);
 }finally{mounted.unmount();globalThis.fetch=original;}
});

test('source切会话后迟到的旧首屏失败不得覆盖新会话成功结果',async()=>{
 const original=globalThis.fetch;let began!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>began=resolve),gate=new Promise<void>(resolve=>release=resolve);
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));
  if(query.session_id==='s1'){began();await gate;return json({error:{code:'ENGINE_UNAVAILABLE',message:'旧会话迟到错误',retryable:true}},503);}
  return json(opening(query, []));
 }) as typeof fetch;
 const mounted=mount();
 try{
  const old=mounted.source.refresh();await started;
  mounted.sid.value='s2';await nextTick();await mounted.source.refresh();
  assert.equal(mounted.source.error.value,null);
  release();await old;await nextTick();
  assert.equal(mounted.source.error.value,null);
  assert.equal(mounted.source.loading.value,false);
 }finally{release();mounted.unmount();globalThis.fetch=original;}
});

test('source翻页失败保留游标与已有事实，健康重试成功才清错',async()=>{
 const original=globalThis.fetch;let healthy=false;let olderReads=0;
 const latest={...run,item_id:'latest',run_id:'latest',seq:20};
 const older={...run,item_id:'older',run_id:'older',seq:10};
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe'))return stream(init);
  const query=JSON.parse(String(init?.body));
  if(query.run_id)return json(detail(query, latest, { ...tool('latest-tool', 'latest'), seq: 21 }));
  if(!query.before)return json(opening(query, [latest], 'older-page'));
  olderReads++;
  if(!healthy)return json({error:{code:'ENGINE_UNAVAILABLE',message:'更早历史读取失败',retryable:true}},503);
  return json({ items: [forAgent(query, older)], before: null });
 }) as typeof fetch;
 const mounted=mount();
 try{
  await mounted.source.refresh();
  assert.equal(mounted.source.session.historyStartSeq.value, 20);
  await mounted.source.expandRun('latest');
  assert.equal(mounted.source.session.historyStartSeq.value, 20, '展开 Run 不改变分页下界');
  await mounted.source.loadOlder();
  assert.equal(mounted.source.error.value,'更早历史读取失败');
  assert.equal(mounted.source.hasMore.value,true,'失败不消费服务端游标');
  assert.equal(mounted.source.session.historyStartSeq.value, 20);
  assert.ok(mounted.source.store.state.nodes.some(node=>node.key==='latest'));
  healthy=true;await mounted.source.loadOlder();
  assert.equal(mounted.source.error.value,null);
  assert.equal(mounted.source.hasMore.value,false);
  assert.equal(mounted.source.session.historyStartSeq.value, 10);
  assert.ok(mounted.source.store.state.nodes.some(node=>node.key==='older'));
  assert.equal(olderReads,2);
 }finally{mounted.unmount();globalThis.fetch=original;}
});

/**
 * 单一数据源回归锁：useSkeletonTimeline 是页面唯一的会话读源。
 *
 * 背景：ChatView 曾经自建一个 useSessionSync（只为 agent/subagents/pending 等快照），
 * 与消息时间线内部的那份互不共享——同一身份首屏 `runs` 发两次、SSE 开两条。现在页面
 * 只从时间线组件 expose 的共享源读，此测试锁死三件事：
 * 1. 打开一个会话只发一次首屏请求。
 * 2. 只建立一条观察订阅。
 * 3. 快照消费（agent/subagents）读的是同一个实例，不再有第二份请求。
 */
test('单一数据源：打开会话只读一次首屏、建立一条订阅，快照随同一实例到达',async()=>{
 const original=globalThis.fetch;let runsRequests=0;let streamRequests=0;let detailRequests=0;
 globalThis.fetch=(async(input,init)=>{
  if(String(input).endsWith('/updates/subscribe')){streamRequests++;return stream(init);}
  const query=JSON.parse(String(init?.body));
  if(query.run_id){detailRequests++;return json(detail(query, run, tool('tool')));}
  runsRequests++;
  return json(opening(query, [run], null, 'active'));
 }) as typeof fetch;
 const mounted=mount();
 try{
  await until(()=>!mounted.source.loading.value&&mounted.source.agent.value!==null);
  await until(()=>runsRequests>0&&streamRequests>0);
  assert.equal(detailRequests,0,'首屏按需读取 Run 详情');
  // 用户显式展开一个 run 时,详情恰好补读一次,且仍是同一实例上的唯一请求。
  await mounted.source.expandRun('r');
  await until(()=>mounted.source.store.state.nodes.some(node=>node.key==='tool'));
  assert.equal(runsRequests,1,'同一身份的首屏请求必须恰好一次');
  assert.equal(streamRequests,1,'同一身份的事件流必须恰好一条');
  assert.equal(detailRequests,1,'显式展开的 run 详情恰好补读一次');
  assert.equal(mounted.source.agent.value?.status,'running','快照来自同一共享实例');
 }finally{mounted.unmount();globalThis.fetch=original;}
});
