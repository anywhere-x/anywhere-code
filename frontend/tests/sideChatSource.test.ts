import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import type { SideChatSourceAnchorDTO } from '../../contracts/side-chat'
import { workbenchResourceKey, type WorkbenchPanel } from '../src/composables/workbenchPanels'
import { deriveRows } from '@anywhere-x/conversation-skeleton'
import { ConversationStore } from '@anywhere-x/conversation-skeleton'
import {
  findSideChatSourceNode,
  findNearestSideChatSourceNode,
  lookupSideChatSource,
  parseSideChatSourceAnchor,
  sideChatSourceAnchorBelongsTo,
  sideChatSourceAnchorFromMetadata,
  sideChatSourceCubicPath,
  sideChatSourceGeometry,
  sideChatSourceOverlayBounds,
  sideChatSourcePointVisible,
  sideChatSourceRectVisible,
  sourceRunIdOf,
} from '../src/composables/sideChatSource'
import { toItem } from './fixtures/chatProjection'
import { chatViewPolicy } from '../src/view/timelinePolicy'
import type { TimelineNode } from '@anywhere-x/conversation-skeleton'

const anchor: SideChatSourceAnchorDTO = {
  session_id: 'source-session',
  agent_id: 'main-agent',
  context_entry_id: 'context-17',
  context_rev: 8,
  seq: 42,
  idx: 1,
  entry_key: 'tool:call-17',
  run_id: 'run-9',
}

function node(overrides: Partial<TimelineNode> = {}): TimelineNode {
  return {
    key: anchor.entry_key,
    sourceEntryKey: anchor.entry_key,
    rev: 3,
    kind: 'toolCall',
    runKey: anchor.run_id ?? undefined,
    seq: anchor.seq,
    idx: anchor.idx,
    terminal: true,
    ...overrides,
  }
}

test('source anchor parser requires the complete committed coordinate', () => {
  assert.deepEqual(parseSideChatSourceAnchor(anchor), anchor)
  assert.deepEqual(
    sideChatSourceAnchorFromMetadata({
      kind: 'side_chat',
      source_session_id: anchor.session_id,
      source_agent_id: anchor.agent_id,
      source_anchor: anchor,
    }),
    anchor,
  )
  assert.equal(
    sideChatSourceAnchorFromMetadata({
      kind: 'side_chat',
      source_session_id: anchor.session_id,
      source_agent_id: 'other-agent',
      source_anchor: anchor,
    }),
    undefined,
    'metadata identity must agree with the nested anchor',
  )

  for (const invalid of [
    { ...anchor, context_rev: -1 },
    { ...anchor, seq: Number.NaN },
    { ...anchor, idx: 1.5 },
    { ...anchor, entry_key: '' },
    { ...anchor, run_id: 42 },
    { ...anchor, context_entry_id: undefined },
  ]) {
    assert.equal(parseSideChatSourceAnchor(invalid), undefined)
  }
})

test('source lookup requires source key, seq, idx and run identity together', () => {
  const exact = node()
  assert.equal(findSideChatSourceNode([exact], anchor), exact)
  assert.equal(sideChatSourceAnchorBelongsTo(anchor, 'source-session', 'main-agent'), true)
  assert.equal(sideChatSourceAnchorBelongsTo(anchor, 'source-session', 'child-agent'), false)

  for (const wrong of [
    node({ sourceEntryKey: 'tool:other' }),
    node({ seq: anchor.seq + 1 }),
    node({ idx: anchor.idx + 1 }),
    node({ runKey: 'other-run' }),
  ]) {
    assert.equal(findSideChatSourceNode([wrong], anchor), undefined)
  }
  assert.equal(
    findSideChatSourceNode([node({ key: 'tool:other', sourceEntryKey: undefined })], anchor),
    undefined,
    'a nearby node with the same run and coordinates cannot become a source target',
  )
})

test('store removal makes a previously valid source anchor unavailable', async () => {
  const store = new ConversationStore('source-session:main-agent')
  let revisions = 0
  const unsubscribe = store.subscribe(() => {
    revisions += 1
  })
  store.reconcile([node()])
  await Promise.resolve()
  assert.equal(findSideChatSourceNode(store.state.nodes, anchor)?.key, anchor.entry_key)
  assert.equal(revisions, 1)
  store.reconcile([])
  await Promise.resolve()
  assert.equal(findSideChatSourceNode(store.state.nodes, anchor), undefined)
  assert.equal(revisions, 2)
  unsubscribe()
})
test('input.received keeps its stable presentation key while retaining the real entry key for source lookup', () => {
  const input = toItem(
    {
      entry_key: 'input.received:42',
      rev: 4,
      seq: 42,
      idx: 1,
      last_seq: 42,
      run_id: 'run-9',
      step: 0,
      kind: 'input.received',
      payload: {
        request_id: 'request-17',
        messages: [{ role: 'user', content: '继续上一轮' }],
      },
    } as never,
    chatViewPolicy,
  )!
  assert.equal(input.key, 'input.received:42')
  assert.equal(input.sourceEntryKey, 'input.received:42')
  const inputAnchor: SideChatSourceAnchorDTO = {
    ...anchor,
    entry_key: 'input.received:42',
    seq: 42,
    idx: 1,
  }
  assert.equal(findSideChatSourceNode([input], inputAnchor), input)
})

test('projected run/group data remains locatable without choosing a recent sibling', () => {
  const run = toItem(
    {
      entry_key: 'run:9',
      rev: 1,
      seq: 40,
      idx: 0,
      last_seq: 44,
      run_id: 'run-9',
      step: 0,
      kind: 'run',
      payload: { outcome: 'completed' },
    } as never,
    chatViewPolicy,
  )!
  const first = toItem(
    {
      entry_key: 'tool:call-17',
      rev: 3,
      seq: 42,
      idx: 1,
      last_seq: 44,
      run_id: 'run-9',
      step: 1,
      kind: 'tool.ended',
      payload: { name: 'Bash', call_id: 'call-17', outcome: 'completed' },
    } as never,
    chatViewPolicy,
  )!
  const second = toItem(
    {
      entry_key: 'tool:call-18',
      rev: 3,
      seq: 43,
      idx: 0,
      last_seq: 44,
      run_id: 'run-9',
      step: 2,
      kind: 'tool.ended',
      payload: { name: 'Bash', call_id: 'call-18', outcome: 'completed' },
    } as never,
    chatViewPolicy,
  )!
  const nodes = [run, first, second]
  const rows = deriveRows(nodes)
  assert.equal(findSideChatSourceNode(nodes, anchor), first)
  const block = rows.find((row) => row.kind === 'runBlock')
  assert.equal(block?.kind, 'runBlock')
  assert.equal(
    block?.rows.some(
      (row) => row.kind === 'fold' && row.items.some((item) => item.key === first.key),
    ),
    true,
  )
  assert.equal(findSideChatSourceNode(nodes, { ...anchor, entry_key: 'tool:missing' }), undefined)
})

test('missing sources select the nearest committed coordinate, prefer the preceding item on a tie and retain exact identity priority', () => {
  const previous = node({ key: 'previous', sourceEntryKey: 'previous', seq: 41, idx: 99 })
  const next = node({ key: 'next', sourceEntryKey: 'next', seq: 43, idx: 0 })
  assert.equal(findNearestSideChatSourceNode([next, previous], anchor), previous)
  const sameSeqBefore = node({ key: 'same-before', sourceEntryKey: 'same-before', idx: 0 })
  const sameSeqAfter = node({ key: 'same-after', sourceEntryKey: 'same-after', idx: 2 })
  assert.equal(findNearestSideChatSourceNode([next, sameSeqAfter, previous, sameSeqBefore], anchor), sameSeqBefore)
  assert.equal(findNearestSideChatSourceNode([sameSeqBefore, node()], anchor)?.key, anchor.entry_key)
  assert.equal(findNearestSideChatSourceNode([sameSeqBefore, sameSeqAfter], { ...anchor, idx: 3 }), sameSeqAfter)
  assert.equal(findNearestSideChatSourceNode([
    previous, node({ key: 'later-in-previous-seq', sourceEntryKey: 'later-in-previous-seq', seq: 41, idx: 100 }),
  ], anchor)?.key, 'later-in-previous-seq')
  for (const invalid of [
    node({ seq: undefined }), node({ idx: undefined }), node({ seq: Infinity }), node({ seq: Number.NaN }),
    node({ idx: -1 }), node({ seq: 1.5 }), node({ sourceEntryKey: undefined }), node({ unread: true }),
    node({ transient: true }),
  ]) assert.equal(findNearestSideChatSourceNode([invalid], { ...anchor, entry_key: 'missing' }), undefined)
  assert.equal(findNearestSideChatSourceNode([], anchor), undefined)
})

const completeLookup = { hasMore: false, historyStartSeq: 1, completeRunIds: new Set<string>() }
function summaryRun(id: string, seq: number, end?: number): TimelineNode {
  return { key: id, sourceEntryKey: id, runId: id, kind: 'run', seq, idx: 0, rev: 1, terminal: true,
    loadState: 'summary', ...(end === undefined ? {} : { forkToSeq: end }) }
}

test('nearest lookup loads relevant run details, including long earlier runs, before accepting a fallback', () => {
  const before = node({ key: 'before', sourceEntryKey: 'before', seq: 38, idx: 0 })
  const longRun = summaryRun('long-run', 1, 44)
  const farRun = summaryRun('far-run', 2, 10)
  const afterRun = summaryRun('after-run', 100, 110)
  assert.deepEqual(lookupSideChatSource([before, farRun, afterRun, longRun], anchor, completeLookup), { kind: 'run', runId: 'long-run' })
  assert.deepEqual(lookupSideChatSource([before, longRun], anchor, { ...completeLookup, completeRunIds: new Set(['long-run']) }), { kind: 'node', node: before })
  assert.deepEqual(lookupSideChatSource([before, farRun, afterRun], anchor, completeLookup), { kind: 'node', node: before })
  assert.deepEqual(lookupSideChatSource([before, summaryRun('legacy-no-end', 1)], anchor, completeLookup), { kind: 'run', runId: 'legacy-no-end' })
  assert.deepEqual(lookupSideChatSource([node(), longRun], anchor, completeLookup), { kind: 'node', node: node() })
  const hiddenTie = summaryRun('potential-tie', 1, 38)
  assert.deepEqual(lookupSideChatSource([before, hiddenTie], anchor, completeLookup), { kind: 'run', runId: 'potential-tie' })
})

test('nearest lookup pages according to the successful history boundary, never the minimum seq of late SSE entries', () => {
  const candidate = node({ key: 'next-visible', sourceEntryKey: 'next-visible', seq: 45, idx: 0 })
  const staleUpdate = node({ key: 'old-sse', sourceEntryKey: 'old-sse', seq: 1, idx: 0 })
  assert.deepEqual(lookupSideChatSource([candidate, staleUpdate], anchor, { ...completeLookup, hasMore: true, historyStartSeq: 44 }), { kind: 'older' })
  assert.deepEqual(lookupSideChatSource([candidate, staleUpdate], anchor, { ...completeLookup, hasMore: true, historyStartSeq: 30 }), { kind: 'node', node: candidate })
  assert.deepEqual(lookupSideChatSource([candidate], anchor, { ...completeLookup, hasMore: true, historyStartSeq: null }), { kind: 'older' })
  assert.deepEqual(lookupSideChatSource([], anchor, completeLookup), { kind: 'missing' })
})

test('source connector geometry is a facing-edge cubic and hides fully clipped endpoints', () => {
  const from = { left: 840, top: 260, width: 140, height: 32, right: 980, bottom: 292 }
  const to = { left: 220, top: 150, width: 260, height: 44, right: 480, bottom: 194 }
  const geometry = sideChatSourceGeometry(from, to)
  assert.deepEqual(geometry.from, { x: 840, y: 276 })
  assert.deepEqual(geometry.to, { x: 480, y: 172 })
  assert.match(geometry.path, /^M 840 276 C /)
  assert.match(geometry.path, / 480 172$/)
  assert.equal(sideChatSourceCubicPath(geometry.from, geometry.to), geometry.path)
  const bounds = sideChatSourceOverlayBounds(geometry.from, geometry.to)
  assert.ok(bounds.left < geometry.to.x && bounds.left < geometry.from.x)
  assert.ok(bounds.left + bounds.width > geometry.from.x)
  assert.ok(bounds.top < geometry.to.y && bounds.top + bounds.height > geometry.from.y)
  assert.equal(sideChatSourceRectVisible(to, { left: 0, top: 0, width: 800, height: 600 }), true)
  assert.equal(
    sideChatSourceRectVisible(
      { ...to, left: -600, right: -340 },
      { left: 0, top: 0, width: 800, height: 600 },
    ),
    false,
  )
  assert.equal(
    sideChatSourceRectVisible({ ...to, width: 0 }, { left: 0, top: 0, width: 800, height: 600 }),
    false,
  )
  assert.equal(
    sideChatSourcePointVisible({ x: 480, y: 172 }, { left: 0, top: 0, width: 800, height: 600 }),
    true,
  )
  assert.equal(
    sideChatSourcePointVisible({ x: 801, y: 172 }, { left: 0, top: 0, width: 800, height: 600 }),
    false,
  )
})

// Run the actual ChatView connector orchestration, with only its outside timeline/clock/identity supplied.
const require = createRequire(import.meta.url)
const ts = require('typescript') as typeof import('typescript')
const { parse } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')
const descriptor = parse(readFileSync(new URL('../src/views/ChatView.vue', import.meta.url), 'utf8')).descriptor
const script = descriptor.scriptSetup!.content
const ast = ts.createSourceFile('ChatView.ts', script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const sourceFunctions = new Set([
  'captureDockScope', 'dockPanelExists', 'clearSideChatConnectionTimers', 'hideSideChatConnection', 'clearSideChatConnection',
  'resetSideChatConnectionTimer', 'sideChatSourceAvailable', 'locateSideChatSource',
])
const sourceVariables = new Set([
  'dockScopeEpoch', 'sideChatConnection', 'sideChatConnectionFading', 'sideChatSourceRequestVersion',
  'sideChatConnectionTimer', 'sideChatConnectionFadeTimer', 'sideChatConnectorTarget',
])
const selected = ast.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return !!statement.name && sourceFunctions.has(statement.name.text)
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(declaration =>
    ts.isIdentifier(declaration.name) && sourceVariables.has(declaration.name.text))
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false
  const call = statement.expression
  if (!ts.isIdentifier(call.expression)) return false
  if (call.expression.text === 'onBeforeUnmount') return ts.isIdentifier(call.arguments[0]) && call.arguments[0].text === 'clearSideChatConnection'
  if (call.expression.text !== 'watch') return false
  const source = call.arguments[0], callback = call.arguments[1]
  return (ts.isIdentifier(source) && ['dockScope', 'sideChatConnectorTarget'].includes(source.text))
    || (ts.isIdentifier(callback) && callback.text === 'clearSideChatConnection')
})
const deps = [
  'computed', 'ref', 'shallowRef', 'watch', 'onBeforeUnmount', 'dockScope', 'workbench', 'workspaceCollapsed',
  'timelineRef', 'timeline', 'store', 'currentAgentId', 'sendViewAlive', 'userScopeVersion',
  'workbenchResourceKey', 'ElMessage', 't', 'window',
]
const code = transformSync(selected.map(statement => statement.getText(ast)).join('\n'), { loader: 'ts', format: 'cjs' }).code
const installSource = new Function(...deps, `${code}\nreturn {locateSideChatSource,sideChatConnection,sideChatConnectionFading,sideChatConnectorTarget,retire:()=>{sendViewAlive=false;}};`)
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
async function flushSource() { for (let i = 0; i < 3; i++) await Vue.nextTick() }
function sourceFixture(context: test.TestContext) {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const effect = Vue.effectScope(), unmountHooks: Array<() => void> = []
  const committedAnchor = { ...anchor }
  const panel: WorkbenchPanel = {
    id: 'side-panel', kind: 'side-chat', sourceSessionId: anchor.session_id,
    sourceAgentId: anchor.agent_id, sourceAnchor: committedAnchor, sessionId: 'side-session', agentId: 'side-main',
  }
  const dockScope = Vue.ref('owner:connection:source'), collapsed = Vue.ref(false)
  const board = { scope: Vue.ref(dockScope.value), panels: Vue.shallowRef([panel]), activeId: Vue.ref(panel.id) }
  const available = Vue.ref(true), target = Vue.shallowRef({ isConnected: true } as HTMLElement)
  const from = { isConnected: true } as HTMLElement
  const store = Vue.reactive({ currentSessionId: anchor.session_id }), currentAgentId = Vue.ref(anchor.agent_id)
  const timeline = { loaded: Vue.ref(true), agent: Vue.shallowRef({ rev: 1 }) }
  const requests: SideChatSourceAnchorDTO[] = [], messages: string[] = [], timerCallbacks: Array<() => void> = []
  let ownerVersion = 0, mounted = true
  let locate: (anchor: SideChatSourceAnchorDTO) => Promise<HTMLElement | null> = async () => target.value
  const timelineRef = Vue.shallowRef({
    sourceRevision: 1,
    hasSourceAnchor: (candidate: SideChatSourceAnchorDTO) => candidate === committedAnchor && available.value,
    sourceAnchorElement: (candidate: SideChatSourceAnchorDTO) => candidate === committedAnchor && available.value ? target.value : null,
    locateSourceAnchor: (candidate: SideChatSourceAnchorDTO) => { requests.push(candidate); return locate(candidate) },
  })
  const clock = {
    setTimeout(callback: () => void, delay: number) { timerCallbacks.push(callback); return setTimeout(callback, delay) },
    clearTimeout(timer: ReturnType<typeof setTimeout>) { clearTimeout(timer) },
  }
  const api = effect.run(() => installSource(
    Vue.computed, Vue.ref, Vue.shallowRef, Vue.watch, (hook: () => void) => unmountHooks.push(hook),
    dockScope, board, collapsed, timelineRef, timeline, store, currentAgentId, true, () => ownerVersion,
    workbenchResourceKey, { info: (message: string) => messages.push(message) }, (key: string) => key, clock,
  ))!
  const retire = () => {
    if (!mounted) return
    mounted = false
    api.retire()
    for (const hook of unmountHooks) hook()
    effect.stop()
  }
  context.after(retire)
  return {
    api, panel, from, target, dockScope, board, collapsed, available, timelineRef, timeline, store, currentAgentId,
    messages, requests, timerCallbacks, retire, changeOwner: () => { ownerVersion++ },
    setLocate: (callback: typeof locate) => { locate = callback },
    locate: () => api.locateSideChatSource(panel, from) as Promise<void>,
  }
}

test('来源点击完成精确定位后保持约3秒，再淡出并释放连线', async context => {
  const f = sourceFixture(context), pending = deferred<HTMLElement | null>()
  f.setLocate(() => pending.promise)
  const locating = f.locate()
  assert.deepEqual(f.requests, [f.panel.kind === 'side-chat' ? f.panel.sourceAnchor : null])
  assert.equal(f.api.sideChatConnection.value, null)
  context.mock.timers.tick(5000)
  pending.resolve(f.target.value); await locating; await flushSource()
  assert.equal(f.api.sideChatConnectorTarget.value, f.target.value)
  assert.equal(f.api.sideChatConnection.value.from, f.from)
  context.mock.timers.tick(2999)
  assert.ok(f.api.sideChatConnection.value)
  assert.equal(f.api.sideChatConnectionFading.value, false)
  context.mock.timers.tick(1)
  assert.ok(f.api.sideChatConnection.value)
  assert.equal(f.api.sideChatConnectionFading.value, true)
  context.mock.timers.tick(399)
  assert.ok(f.api.sideChatConnection.value)
  context.mock.timers.tick(1); await flushSource()
  assert.equal(f.api.sideChatConnection.value, null)
  assert.equal(f.api.sideChatConnectorTarget.value, null)
  assert.deepEqual(f.messages, [])
})

test('重复点击始终重新定位，保留连线并从本次成功定位重新计时', async context => {
  const f = sourceFixture(context)
  await f.locate(); await flushSource()
  context.mock.timers.tick(2500)
  const previous = f.api.sideChatConnection.value, pending = deferred<HTMLElement | null>()
  const staleHold = f.timerCallbacks.at(-1)!
  f.setLocate(() => pending.promise)
  const locating = f.locate()
  assert.equal(f.requests.length, 2)
  assert.equal(f.api.sideChatConnection.value, previous, '第二击不能切换关闭或造成定位等待期间闪烁')
  staleHold()
  context.mock.timers.tick(5000)
  assert.equal(f.api.sideChatConnection.value, previous, '最新定位耗时较长时不能被上次显示的到期计时取消')
  assert.equal(f.api.sideChatConnectionFading.value, false)
  pending.resolve(f.target.value); await locating; await flushSource()
  context.mock.timers.tick(2999)
  assert.ok(f.api.sideChatConnection.value)
  assert.equal(f.api.sideChatConnectionFading.value, false)
  context.mock.timers.tick(1)
  assert.equal(f.api.sideChatConnectionFading.value, true)
})

test('淡出期间点击恢复连线且旧淡出回调不能隐藏新显示周期', async context => {
  const f = sourceFixture(context)
  await f.locate(); await flushSource()
  context.mock.timers.tick(3000)
  const staleFade = f.timerCallbacks.at(-1)!
  assert.equal(f.api.sideChatConnectionFading.value, true)
  const locating = f.locate()
  assert.ok(f.api.sideChatConnection.value)
  assert.equal(f.api.sideChatConnectionFading.value, false)
  staleFade()
  await locating; await flushSource()
  context.mock.timers.tick(400)
  assert.ok(f.api.sideChatConnection.value)
  assert.equal(f.api.sideChatConnectionFading.value, false)
  context.mock.timers.tick(2600)
  assert.equal(f.api.sideChatConnectionFading.value, true)
})

test('连续来源定位只接受最新点击，旧成功或失败不改连线和计时', async context => {
  for (const order of ['older-first', 'newer-first', 'older-fails'] as const) await context.test(order, async context => {
    const f = sourceFixture(context), first = deferred<HTMLElement | null>(), latest = deferred<HTMLElement | null>()
    f.setLocate(() => f.requests.length === 1 ? first.promise : latest.promise)
    const older = f.locate(), newer = f.locate()
    if (order === 'older-first') {
      first.resolve(f.target.value); await older
      assert.equal(f.api.sideChatConnection.value, null)
    }
    latest.resolve(f.target.value); await newer; await flushSource()
    const connection = f.api.sideChatConnection.value
    context.mock.timers.tick(1000)
    if (order === 'newer-first') { first.resolve(f.target.value); await older }
    if (order === 'older-fails') { first.reject(new Error('stale locator')); await older }
    assert.equal(f.api.sideChatConnection.value, connection)
    assert.deepEqual(f.messages, [])
    context.mock.timers.tick(2000)
    assert.equal(f.api.sideChatConnectionFading.value, true, '迟到旧结果不能延长新点击的显示周期')
  })
})

test('切tab、收起、作用域往返和卸载使未完成定位永久失效', async context => {
  for (const boundary of ['tab', 'collapse', 'scope', 'board-scope', 'owner', 'unmount'] as const) await context.test(boundary, async context => {
    const f = sourceFixture(context), pending = deferred<HTMLElement | null>()
    f.setLocate(() => pending.promise)
    const locating = f.locate()
    if (boundary === 'tab') { f.board.activeId.value = 'other'; f.board.activeId.value = f.panel.id }
    if (boundary === 'collapse') { f.collapsed.value = true; f.collapsed.value = false }
    if (boundary === 'scope') { f.dockScope.value = 'other'; f.dockScope.value = 'owner:connection:source' }
    if (boundary === 'board-scope') { f.board.scope.value = 'other'; f.board.scope.value = f.dockScope.value }
    if (boundary === 'owner') f.changeOwner()
    if (boundary === 'unmount') f.retire()
    pending.resolve(f.target.value); await locating; await flushSource()
    assert.equal(f.api.sideChatConnection.value, null)
    context.mock.timers.tick(10000)
    assert.equal(f.api.sideChatConnection.value, null)
    assert.deepEqual(f.messages, [])
  })
})

test('切tab或卸载清理已显示/淡出的计时器，切回不会恢复旧连线', async context => {
  for (const phase of ['visible', 'fading'] as const) for (const boundary of ['tab', 'unmount'] as const) await context.test(`${phase}/${boundary}`, async context => {
    const f = sourceFixture(context)
    await f.locate(); await flushSource()
    if (phase === 'fading') context.mock.timers.tick(3000)
    const staleTimer = f.timerCallbacks.at(-1)!
    if (boundary === 'tab') { f.board.activeId.value = 'other'; f.board.activeId.value = f.panel.id }
    else f.retire()
    staleTimer(); context.mock.timers.tick(10000); await flushSource()
    assert.equal(f.api.sideChatConnection.value, null)
    assert.equal(f.api.sideChatConnectionFading.value, false)
  })
})

test('来源目标暂不可见只隐藏旧连线，同一有效点击确认新目标后重新显示并计时', async context => {
  const f = sourceFixture(context)
  await f.locate(); await flushSource()
  const pending = deferred<HTMLElement | null>()
  f.setLocate(() => pending.promise)
  const locating = f.locate()
  f.available.value = false; await flushSource()
  assert.equal(f.api.sideChatConnection.value, null)
  f.available.value = true
  pending.resolve(f.target.value); await locating; await flushSource()
  assert.equal(f.api.sideChatConnectorTarget.value, f.target.value)
  context.mock.timers.tick(2999)
  assert.ok(f.api.sideChatConnection.value)
  context.mock.timers.tick(1)
  assert.equal(f.api.sideChatConnectionFading.value, true)
  context.mock.timers.tick(400); await flushSource()
  assert.equal(f.api.sideChatConnection.value, null)
  assert.deepEqual(f.messages, [])
})

test('定位未确认目标时清理旧连线并提示不可用，不接受失效或未验证的候选', async context => {
  for (const failure of ['missing', 'reject', 'source-removed', 'anchor-changed'] as const) await context.test(failure, async context => {
    const f = sourceFixture(context)
    await f.locate(); await flushSource()
    const pending = deferred<HTMLElement | null>()
    f.setLocate(() => pending.promise)
    const locating = f.locate()
    if (failure === 'source-removed') f.available.value = false
    if (failure === 'anchor-changed' && f.panel.kind === 'side-chat') {
      f.board.panels.value = [{ ...f.panel, sourceAnchor: { ...anchor, entry_key: 'other-source' } }]
    }
    if (failure === 'reject') pending.reject(new Error('source read failed'))
    else pending.resolve(failure === 'missing' ? null : f.target.value)
    await locating; await flushSource()
    assert.equal(f.api.sideChatConnection.value, null)
    assert.equal(f.messages.length, failure === 'anchor-changed' ? 0 : 1)
    context.mock.timers.tick(10000)
    assert.equal(f.api.sideChatConnection.value, null)
  })
})

test('非当前tab、断开的按钮和未授权作用域不能发起定位', async context => {
  for (const gate of ['tab', 'collapse', 'disconnected', 'scope'] as const) await context.test(gate, async context => {
    const f = sourceFixture(context)
    if (gate === 'tab') f.board.activeId.value = 'other'
    if (gate === 'collapse') f.collapsed.value = true
    if (gate === 'disconnected') Object.assign(f.from, { isConnected: false })
    if (gate === 'scope') f.board.scope.value = 'other'
    await f.locate()
    assert.deepEqual(f.requests, [])
    assert.equal(f.api.sideChatConnection.value, null)
  })
})

// Keep the whole Timeline locator real: only history reads, DOM surfaces and animation completion are controlled.
const timelineDescriptor = parse(readFileSync(new URL('../src/components/chat/ChatSkeletonTimeline.vue', import.meta.url), 'utf8')).descriptor
const timelineAst = ts.createSourceFile('ChatSkeletonTimeline.ts', timelineDescriptor.scriptSetup!.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const locatorFunctions = new Set([
  'sourceAnchorLookup', 'sourceAnchorNode', 'timelineElementIsHidden', 'elementsWithTimelineKey', 'exactSourceAnchorElement',
  'runBlockElement', 'foldElementForNode', 'sourceAnchorElement', 'refreshTimelineView', 'ensureSourceAnchorLoaded',
  'settleTimelineMotion', 'expandRunForSource', 'expandFoldForSource', 'locateSourceAnchor',
])
const locatorStatements = timelineAst.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return !!statement.name && locatorFunctions.has(statement.name.text)
  return ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration =>
    ts.isIdentifier(declaration.name) && declaration.name.text === 'sourceLocateGeneration')
})
const locatorCode = transformSync(locatorStatements.map(statement => statement.getText(timelineAst)).join('\n'), { loader: 'ts', format: 'cjs' }).code
const installLocator = new Function(
  'nextTick', 'sourceRevision', 'sessionId', 'agentId', 'source', 'hostEl', 'view', 'display',
  'sideChatSourceAnchorBelongsTo', 'lookupSideChatSource', 'sourceRunIdOf', 'deriveRows',
  `${locatorCode}\nreturn {locateSourceAnchor,sourceAnchorElement,hasSourceAnchor:anchor=>Boolean(sourceAnchorNode(anchor))};`,
)
type LocatorPhase = 'history' | 'detail' | 'run-motion' | 'fold-motion' | 'before-scroll'
function realLocatorFixture(context: test.TestContext, phase?: LocatorPhase, managedScroll = true) {
  const store = new ConversationStore('source-session:main-agent'), revision = Vue.ref(0)
  const runNode = {
    key: anchor.run_id!, sourceEntryKey: anchor.run_id, kind: 'run', runId: anchor.run_id, seq: 40, idx: 0, rev: 1, terminal: true, loadState: 'complete',
  } as TimelineNode & { loadState: string }
  const items = [anchor.entry_key, 'tool:sibling'].map((key, index) => toItem({
    entry_key: key, kind: 'tool.ended', seq: anchor.seq + index, idx: index === 0 ? anchor.idx : 0,
    last_seq: 44, run_id: anchor.run_id, step: 1, rev: 1,
    payload: { name: 'Bash', call_id: key, outcome: 'completed' },
  } as never, chatViewPolicy)!)
  const facts = [runNode, ...items]
  const foldRow = deriveRows(facts).flatMap(row => row.kind === 'runBlock' ? row.rows : [row]).find(row => row.kind === 'fold')
  assert.ok(foldRow?.kind === 'fold', 'fixture must use a real derived tool group')
  const effects: Array<{ kind: string; key?: string; options?: unknown }> = []
  function seed(state: 'missing' | 'summary' | 'complete') {
    store.reconcile(state === 'missing' ? [] : state === 'summary' ? [{ ...runNode, loadState: 'summary' }] : facts)
  }
  seed(phase === 'history' ? 'missing' : phase === 'detail' ? 'summary' : 'complete')
  context.after(store.subscribe(() => { revision.value++ }))
  function element(dataset: Record<string, string>, parentElement: HTMLElement | null): HTMLElement {
    return {
      dataset, parentElement, isConnected: true,
      closest(selector: string) {
        for (let current: HTMLElement | null = this as unknown as HTMLElement; current; current = current.parentElement) {
          if (selector === `[data-hv="${current.dataset.hv}"]` || selector === `[data-hv-state="${current.dataset.hvState}"]`) return current
        }
        return null
      },
      getAnimations: () => [],
      scrollIntoView: (options: unknown) => { effects.push({ kind: 'fallback-scroll', options }) },
    } as unknown as HTMLElement
  }
  const root = element({}, null)
  const run = element({ hv: 'run-block', hvKey: runNode.key, hvRun: anchor.run_id!, hvCollapsed: phase === 'fold-motion' || phase === 'before-scroll' ? 'false' : 'true' }, root)
  const fold = element({ hv: 'fold', hvKey: foldRow.key, hvExpanded: phase === 'before-scroll' ? 'true' : 'false' }, run)
  const entries = new Map(items.map(item => [item.key, element({ hv: 'entry-row', hvKey: item.key }, fold)]))
  const target = entries.get(anchor.entry_key)!
  const head = { click: () => { effects.push({ kind: 'expand-fold' }); fold.dataset.hvExpanded = 'true' } } as unknown as HTMLElement
  fold.querySelector = (() => head) as HTMLElement['querySelector']
  root.querySelectorAll = ((selector: string) => {
    const hasRun = store.state.nodes.some(item => item.kind === 'run' && sourceRunIdOf(item) === anchor.run_id)
    const currentFold = deriveRows(store.state.nodes).flatMap(row => row.kind === 'runBlock' ? row.rows : [row]).find(row => row.kind === 'fold')
    if (currentFold?.kind === 'fold') fold.dataset.hvKey = currentFold.key
    const visibleEntries = store.state.nodes.filter(item => item.kind !== 'run').map(item => {
      if (!entries.has(item.key)) entries.set(item.key, element({ hv: 'entry-row', hvKey: item.key }, run))
      const entry = entries.get(item.key)!
      Object.assign(entry, { parentElement: currentFold?.kind === 'fold' && currentFold.items.some(child => child.key === item.key) ? fold : run })
      return entry
    })
    if (selector === '[data-hv="run-block"]') return hasRun ? [run] : []
    if (selector === '[data-hv="fold"]') return currentFold ? [fold] : []
    return [...(hasRun ? [run] : []), ...(currentFold ? [fold] : []), ...visibleEntries]
  }) as unknown as HTMLElement['querySelectorAll']
  const entered = deferred<void>(), release = deferred<void>()
  let loadOlder = async () => { seed('complete') }, expandRun = async () => { seed('complete') }
  if (phase === 'history') loadOlder = async () => { entered.resolve(); await release.promise; seed('summary') }
  if (phase === 'detail') expandRun = async () => { entered.resolve(); await release.promise; seed('complete') }
  if (phase === 'run-motion' || phase === 'fold-motion' || phase === 'before-scroll') {
    const motionRoot = phase === 'run-motion' ? run : fold
    motionRoot.getAnimations = () => {
      entered.resolve()
      return [{ effect: { getComputedTiming: () => ({ iterations: 1, duration: 260 }) }, finished: release.promise } as unknown as Animation]
    }
  }
  const source = {
    store, hasMore: Vue.ref(phase === 'history'),
    session: { historyStartSeq: Vue.ref<number | null>(phase === 'history' ? null : 40),
      olderCursor: Vue.ref<string | null>(phase === 'history' ? 'older' : null), loadedRunIds: Vue.shallowRef(new Set<string>()) },
    loadOlder: async () => {
      effects.push({ kind: 'read-history' }); await loadOlder(); source.hasMore.value = false
      source.session.olderCursor.value = null; source.session.historyStartSeq.value = 40
    },
    expandRun: async (key: string) => { effects.push({ kind: 'read-detail', key }); await expandRun() },
  }
  const view = {
    refresh: () => { effects.push({ kind: 'refresh' }) },
    scrollToKey: (key: string, ...options: unknown[]) => { effects.push({ kind: 'scroll', key, options }); return managedScroll },
  }
  const display = { set: (key: string) => { effects.push({ kind: 'expand-run', key }); run.dataset.hvCollapsed = 'false' } }
  const sessionId = Vue.ref(anchor.session_id), agentId = Vue.ref(anchor.agent_id)
  const api = installLocator(Vue.nextTick, revision, sessionId, agentId, source, Vue.shallowRef(root), view, display,
    sideChatSourceAnchorBelongsTo, lookupSideChatSource, sourceRunIdOf, deriveRows)
  return { api, effects, target, source, store, facts, entries, run, fold, sessionId, agentId, entered: entered.promise, release: () => release.resolve() }
}
function connectRealLocator(parent: ReturnType<typeof sourceFixture>, locator: ReturnType<typeof realLocatorFixture>) {
  parent.timelineRef.value = { sourceRevision: 1, ...locator.api }
}

test('父来源编排组合真实Timeline定位器，展开精确工具分组并按原滚动路径显示连线', async context => {
  for (const managed of [true, false]) await context.test(managed ? 'managed-scroll' : 'fallback-scroll', async context => {
    const f = sourceFixture(context), locator = realLocatorFixture(context, undefined, managed)
    connectRealLocator(f, locator)
    await f.locate(); await flushSource()
    assert.equal(f.api.sideChatConnectorTarget.value, locator.target)
    assert.deepEqual(locator.effects.filter(effect => effect.kind.startsWith('expand')).map(effect => effect.kind), ['expand-run', 'expand-fold'])
    assert.deepEqual(locator.effects.find(effect => effect.kind === 'scroll'), { kind: 'scroll', key: anchor.entry_key, options: ['start', 'center', 'smooth'] })
    assert.equal(locator.effects.filter(effect => effect.kind === 'fallback-scroll').length, managed ? 0 : 1)
    context.mock.timers.tick(3000)
    assert.equal(f.api.sideChatConnectionFading.value, true)
    context.mock.timers.tick(400); await flushSource()
    assert.equal(f.api.sideChatConnection.value, null)
  })
})

test('来源条目被移除后，父连线与真实定位器一致选择最近节点，原锚点不改写', async context => {
  const f = sourceFixture(context), locator = realLocatorFixture(context)
  locator.store.reconcile(locator.facts.filter(item => item.key !== anchor.entry_key))
  connectRealLocator(f, locator)
  const provenance = structuredClone(f.panel.kind === 'side-chat' ? f.panel.sourceAnchor : null)
  await f.locate(); await flushSource()
  assert.equal(f.api.sideChatConnectorTarget.value?.dataset.hvKey, 'tool:sibling')
  assert.equal(locator.effects.find(effect => effect.kind === 'scroll')?.key, 'tool:sibling')
  assert.deepEqual(f.panel.kind === 'side-chat' ? f.panel.sourceAnchor : null, provenance)
  assert.deepEqual(f.messages, [])
})

test('定位动画期间原条目移除，当次点击重新解析邻近目标且不滚动已删除条目', { timeout: 5000 }, async context => {
  const locator = realLocatorFixture(context, 'run-motion')
  const locating = locator.api.locateSourceAnchor(anchor)
  await locator.entered
  locator.store.reconcile(locator.facts.filter(item => item.key !== anchor.entry_key))
  locator.release()
  assert.equal((await locating)?.dataset.hvKey, 'tool:sibling')
  assert.deepEqual(locator.effects.filter(effect => effect.kind === 'scroll').map(effect => effect.key), ['tool:sibling'])
})

test('已有连线的重复点击遇到Wait移除，父级只清旧几何并允许真实定位器展开折叠近邻', { timeout: 5000 }, async context => {
  const f = sourceFixture(context), locator = realLocatorFixture(context, 'run-motion')
  const before = [40, 41].map((seq, index) => toItem({
    entry_key: `before-${index}`, kind: 'tool.ended', seq, idx: 1, last_seq: seq,
    run_id: anchor.run_id, step: index, rev: 1,
    payload: { name: 'Bash', call_id: `before-${index}`, outcome: 'completed' },
  } as never, chatViewPolicy)!)
  const wait = toItem({ entry_key: anchor.entry_key, kind: 'tool.dispatched', seq: anchor.seq, idx: anchor.idx,
    last_seq: anchor.seq, run_id: anchor.run_id, step: 2, rev: 1,
    payload: { name: 'WaitMailbox', call_id: 'waiting' },
  } as never, chatViewPolicy)!
  const runningRun = { ...locator.facts[0], terminal: false, loadState: 'loading' }
  locator.store.reconcile([runningRun, ...before, wait])
  locator.run.dataset.hvCollapsed = 'false'
  const waitForMotion = locator.run.getAnimations
  locator.run.getAnimations = () => []
  connectRealLocator(f, locator)
  await f.locate(); await flushSource()
  assert.equal(f.api.sideChatConnectorTarget.value?.dataset.hvKey, anchor.entry_key)
  locator.run.getAnimations = waitForMotion
  const locating = f.locate(); await locator.entered
  locator.store.reconcile([runningRun, ...before]); await flushSource()
  assert.equal(f.api.sideChatConnection.value, null, '折叠目标暂不可见时清掉旧连线')
  assert.equal(locator.fold.dataset.hvExpanded, 'false')
  locator.release(); await locating; await flushSource()
  assert.equal(locator.fold.dataset.hvExpanded, 'true')
  assert.equal(f.api.sideChatConnectorTarget.value?.dataset.hvKey, 'before-1')
  assert.deepEqual(locator.effects.filter(effect => effect.kind === 'scroll').map(effect => effect.key), [anchor.entry_key, 'before-1'])
  assert.deepEqual(f.messages, [])
})

test('原run整体不存在时按新目标所属run展开，且拒绝跨会话或Agent定位', async context => {
  const locator = realLocatorFixture(context)
  const removedRunAnchor = { ...anchor, run_id: 'removed-run', entry_key: 'removed-source' }
  assert.equal((await locator.api.locateSourceAnchor(removedRunAnchor))?.dataset.hvKey, anchor.entry_key)
  assert.equal(locator.effects.find(effect => effect.kind === 'expand-run')?.key, anchor.run_id)
  const before = [...locator.effects]
  assert.equal(await locator.api.locateSourceAnchor({ ...removedRunAnchor, session_id: 'other-session' }), null)
  assert.equal(await locator.api.locateSourceAnchor({ ...removedRunAnchor, agent_id: 'child' }), null)
  assert.deepEqual(locator.effects, before)
})

test('已expand_recent但投影仍为summary时沿用完整收据，不重复读详情', async context => {
  const locator = realLocatorFixture(context)
  locator.store.reconcile(locator.facts.filter(item => item.key !== anchor.entry_key).map(item => item.kind === 'run' ? { ...item, loadState: 'summary' } : item))
  locator.source.session.loadedRunIds.value = new Set([anchor.run_id!])
  assert.equal((await locator.api.locateSourceAnchor(anchor))?.dataset.hvKey, 'tool:sibling')
  assert.equal(locator.effects.some(effect => effect.kind === 'read-detail'), false)
})

test('详情读取未完成或失败不当作来源已移除，保留重试而不滚到不完整候选', async context => {
  for (const mode of ['no-receipt', 'rejected'] as const) await context.test(mode, async context => {
    const locator = realLocatorFixture(context)
    locator.store.reconcile([summaryRun(anchor.run_id!, 40, 44)])
    let reads = 0
    locator.source.expandRun = async () => { reads++; if (mode === 'rejected') throw new Error('offline') }
    assert.equal(await locator.api.locateSourceAnchor(anchor), null)
    assert.equal(reads, 1)
    assert.equal(locator.effects.some(effect => effect.kind === 'scroll'), false)
  })
})

test('空分页只要cursor继续推进就继续查找，循环cursor则停止且不接受未覆盖近邻', async context => {
  for (const cycle of [false, true]) await context.test(cycle ? 'cycle' : 'empty-page', async context => {
    const locator = realLocatorFixture(context)
    locator.store.reconcile(locator.facts.filter(item => item.key !== anchor.entry_key))
    locator.source.hasMore.value = true
    locator.source.session.historyStartSeq.value = 44
    locator.source.session.olderCursor.value = 'page-A'
    let reads = 0
    locator.source.loadOlder = async () => {
      reads++
      locator.source.session.olderCursor.value = reads === 1 ? 'page-B' : cycle ? 'page-A' : null
      if (!cycle && reads === 2) {
        locator.source.hasMore.value = false; locator.source.session.historyStartSeq.value = 40
      }
    }
    const result = await locator.api.locateSourceAnchor(anchor)
    assert.equal(reads, 2)
    assert.equal(result?.dataset.hvKey ?? null, cycle ? null : 'tool:sibling')
    assert.equal(locator.effects.some(effect => effect.kind === 'scroll'), !cycle)
  })
})

test('真实来源定位在每个异步阶段失效后不再展开或滚动，tab往返也不复活连线', { timeout: 5000 }, async context => {
  for (const phase of ['history', 'detail', 'run-motion', 'fold-motion', 'before-scroll'] as const) {
    for (const boundary of ['tab', 'collapse', 'scope', 'board-scope', 'owner', 'timeline', 'unmount'] as const) await context.test(`${phase}/${boundary}`, async context => {
      const f = sourceFixture(context), locator = realLocatorFixture(context, phase)
      connectRealLocator(f, locator)
      const locating = f.locate()
      await locator.entered
      const beforeInvalidation = [...locator.effects]
      if (boundary === 'tab') { f.board.activeId.value = 'other'; f.board.activeId.value = f.panel.id }
      if (boundary === 'collapse') { f.collapsed.value = true; f.collapsed.value = false }
      if (boundary === 'scope') { f.dockScope.value = 'other'; f.dockScope.value = 'owner:connection:source' }
      if (boundary === 'board-scope') { f.board.scope.value = 'other'; f.board.scope.value = f.dockScope.value }
      if (boundary === 'owner') f.changeOwner()
      if (boundary === 'timeline') f.timelineRef.value = { ...f.timelineRef.value }
      if (boundary === 'unmount') f.retire()
      locator.release(); await locating; await flushSource()
      assert.deepEqual(locator.effects, beforeInvalidation, '失效后不能再产生详情读取、run/fold展开、refresh或滚动副作用')
      assert.equal(f.api.sideChatConnection.value, null)
      context.mock.timers.tick(10000)
      assert.equal(f.api.sideChatConnection.value, null)
      assert.deepEqual(f.messages, [])
    })
  }
})

test('真实定位被后续点击取代时，旧展开等待完成不能再滚动或重置新连线', async context => {
  const f = sourceFixture(context), locator = realLocatorFixture(context, 'run-motion')
  connectRealLocator(f, locator)
  const older = f.locate(); await locator.entered
  await f.locate(); await flushSource()
  const connection = f.api.sideChatConnection.value, beforeOldCompletion = [...locator.effects]
  assert.ok(connection)
  locator.release(); await older; await flushSource()
  assert.deepEqual(locator.effects, beforeOldCompletion)
  assert.equal(f.api.sideChatConnection.value, connection)
  assert.equal(locator.effects.filter(effect => effect.kind === 'scroll').length, 1)
})
