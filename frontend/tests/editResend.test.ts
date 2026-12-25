import assert from 'node:assert/strict'
import test from 'node:test'
import { createEditResends, EDIT_RESEND_DRAFT_KEY } from '../src/composables/editResend'
import { createSendIntents } from '../src/composables/sendIntent'
import type { RewindSessionFromCheckpointResponse } from '@anywhere-x/engine-sdk'
import { appStorage } from '../src/utils/appStorage'
import type { StorageWriteResult } from '../../contracts/desktop-storage'
import { adoptUserScope, clearUserScope, onUserScopeChange } from '../src/utils/userScope'
import type { StoredUserImage } from '../src/types/userImages'

const checkpointId = 'checkpoint-published-by-engine'

function receipt(session_id: string, _checkpointId: string, request_id: string): RewindSessionFromCheckpointResponse {
  return { status: 'rewound', request_id, session_id }
}
function memoryStorage() {
  const entries = new Map<string, string>()
  return { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value) }, setItemDurable: (key: string, value: string): StorageWriteResult => { entries.set(key, value); return {status: 'persisted'} }, removeItem: (key: string) => { entries.delete(key) } }
}
function setup(storage = memoryStorage(), recover?: Parameters<typeof createSendIntents>[0]['recover']) {
  let serial = 0, failChat = true, failRollback = false
  const rollbacks: unknown[][] = [], posts: any[][] = []
  const sends = createSendIntents({ requestId: () => `chat-${++serial}`, create: async () => ({ id: 'unused' }), images: async () => [],
    chat: async (...args) => { posts.push(args); if (failChat) throw new Error('accepted response lost'); return { status: posts.length > 1 ? 'already_delivered' : 'delivered' } },
    recover,
  })
  const rollback = async (...args: [string, string, string]) => { rollbacks.push(args); if (failRollback) throw new Error('rollback response lost'); return receipt(...args) }
  const createStore = () => createEditResends({ storage, requestId: () => `rewind-${++serial}`, rollback, send: sends.send })
  const store = createStore()
  const snapshot = { sessionId: 'source', metadata: { source: 'product', nested: [null, false, 3] }, sourceText: '完整编辑稿\n[file](file://device/fixture/a.txt)', content: '完整编辑稿\n[file](file://device/fixture/a.txt)', images: [], selectionVersion: 1, workspaceChoiceVersion: 1,
    overrides: { model_id: 'selected-model', thinking: 'off', runtime_overrides: { permission: { preset: 'workspace_default', name: '  产品模式  ' }, workspaces: [{ id: 'workspace', device_id: 'device', path: '/fixture' }], active_workspace_id: 'workspace' } },
  }
  const intent = sends.capture('explicit-edit-draft', 1, snapshot)
  return { storage, store, createStore, sends, snapshot, intent, rollbacks, posts,
    failChat: (value: boolean) => { failChat = value }, failRollback: (value: boolean) => { failRollback = value } }
}

test('冷启动身份未确认时不展示私有稿，首次确认同账号才恢复', () => {
  const storage = memoryStorage()
  storage.setItem(EDIT_RESEND_DRAFT_KEY, JSON.stringify({ owner: 'startup-owner', operations: [{
    sourceRequestId: 'old-input', sourceDraftId: 'edit-draft', sourceAgentId: 'source-agent', toSeq: 0, rollbackRequestId: 'rewind-stable', rewound: true,
    intent: { requestId: 'chat-stable', createRequestId: 'unused-stable', revision: 1, snapshot: {
      sessionId: 'source', sourceText: 'PRIVATE-STARTUP-DRAFT', content: 'PRIVATE-STARTUP-DRAFT', metadata: { source: 'product', nested: [null, false, 3] }, images: [],
      selectionVersion: 0, workspaceChoiceVersion: 0, overrides: { model_id: 'model', thinking: 'off' },
    } },
  }] }))
  let writes = 0
  const store = createEditResends({ storage, requestId: () => 'unused', rollback: async (...args) => { writes++; return receipt(...args) }, send: async () => { writes++; throw new Error('unexpected send') } })
  try {
    assert.deepEqual(store.operations.value, [])
    assert.equal(writes, 0)
    adoptUserScope('startup-owner')
    assert.equal(store.operations.value[0].intent.snapshot.sourceText, 'PRIVATE-STARTUP-DRAFT')
    assert.deepEqual(store.operations.value[0].intent.snapshot.metadata, { source: 'product', nested: [null, false, 3] })
    assert.equal(store.operations.value[0].rewound, true)
    assert.equal(writes, 0, '恢复只展示，不自动写入引擎')
  } finally { store.dispose() }
})

for (const fault of ['BEGIN_LOCK', 'CONSTRAINT', 'COMMIT_LOCK']) test(`首次无稿/${fault}：构造只读，capture失败不回退，错误保留至确认保存`, async () => {
  adoptUserScope(`edit-missing-${fault}`)
  const f = setup(); f.failChat(false)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const disk = new Map<string, string>()
  let locked = true, writes = 0, removals = 0
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { anywhereDesktop: {
    storageRead: (key: string) => ({ status: 'read', value: disk.get(key) ?? null }),
    storageGet: (key: string) => disk.get(key) ?? null,
    storageSet: (key: string, value: string) => { writes++; if (locked) return { status: 'failed', code: 'WRITE_FAILED' }; disk.set(key, value); return { status: 'persisted' } },
    storageRemove: (key: string) => { removals++; if (locked) return { status: 'failed', code: 'WRITE_FAILED' }; disk.delete(key); return { status: 'persisted' } },
  } } })
  let store: ReturnType<typeof createEditResends> | undefined
  try {
    store = createEditResends({ storage: appStorage, requestId: () => 'stable-rewind', rollback: async (...args) => { f.rollbacks.push(args); return receipt(...args) }, send: f.sends.send })
    assert.deepEqual(store.operations.value, []); assert.equal(store.storageError.value, null)
    assert.equal(writes, 0); assert.equal(removals, 0, 'missing restoration must not attempt a delete')
    assert.throws(() => store!.capture('old-input', 'edit-draft', 'source-agent', checkpointId, f.intent), /无法保存编辑重发草稿/)
    const failure = store.storageError.value; assert.ok(failure)
    assert.equal(store.retryStorage(), true); assert.equal(store.storageError.value, failure, 'a scope check is not a durable acknowledgement')
    await assert.rejects(store.send(store.operations.value[0]), /无法保存编辑重发草稿/)
    assert.equal(f.rollbacks.length, 0); assert.equal(f.posts.length, 0); assert.equal(removals, 0)
    locked = false
    await store.send(store.operations.value[0])
    assert.equal(f.rollbacks.length, 1); assert.equal(f.posts.length, 1)
    assert.equal(store.storageError.value, null); assert.equal(disk.has(EDIT_RESEND_DRAFT_KEY), false)
  } finally {
    store?.dispose(); f.store.dispose()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else delete (globalThis as Record<string, unknown>).window
  }
})

for (const fault of ['READ_FAILED', 'INVALID_JSON']) test(`${fault}：恢复失败不删除或覆盖旧稿，解除后恢复原ID再持久化`, async () => {
  adoptUserScope(`edit-unreadable-${fault}`)
  const f = setup(); f.failChat(false)
  const original = f.store.capture('old-input', 'edit-draft', 'source-agent', checkpointId, f.intent)
  const saved = f.storage.getItem(EDIT_RESEND_DRAFT_KEY)!
  f.store.dispose()
  let broken = true, writes = 0, removals = 0
  const readError = Object.assign(new Error('canonical read failed'), { code: 'READ_FAILED' })
  const storage = {
    getItem: () => { if (broken && fault === 'READ_FAILED') throw readError; return broken ? '{unreadable' : saved },
    setItemDurable: (key: string, value: string): StorageWriteResult => { writes++; return f.storage.setItemDurable(key, value) },
    removeItem: (key: string) => { removals++; f.storage.removeItem(key) },
  }
  const store = createEditResends({ storage, requestId: () => 'must-not-replace', rollback: async (...args) => { f.rollbacks.push(args); return receipt(...args) }, send: f.sends.send })
  try {
    assert.ok(store.storageError.value); assert.equal(store.pendingStorageAction.value, 'restore')
    if (fault === 'READ_FAILED') assert.equal(store.storageError.value, readError)
    assert.throws(() => store.capture('other-input', 'other-draft', 'source-agent', checkpointId, f.intent))
    assert.deepEqual(store.operations.value, []); assert.equal(writes, 0); assert.equal(removals, 0)
    assert.equal(f.storage.getItem(EDIT_RESEND_DRAFT_KEY), saved)
    assert.equal(store.retryStorage(), false); assert.equal(writes, 0); assert.equal(removals, 0)
    broken = false
    assert.equal(store.retryStorage(), true); assert.equal(store.pendingStorageAction.value, null)
    const restored = store.operations.value[0]
    assert.equal(restored.intent.requestId, original.intent.requestId); assert.equal(restored.rollbackRequestId, original.rollbackRequestId)
    assert.equal(restored.intent.snapshot.sourceText, original.intent.snapshot.sourceText)
    assert.equal(writes, 0); assert.equal(removals, 0, 'successful restore remains read-only')
    assert.ok(store.storageError.value, 'read-only recovery must not acknowledge a previous failed mutation')
    await store.send(restored)
    assert.equal(store.storageError.value, null); assert.equal(f.rollbacks.length, 1); assert.equal(f.posts.length, 1)
  } finally { store.dispose(); f.store.dispose() }
})

test('注销/账号切换删除失败先清内存且不打断其他scope监听器，确认清除后才允许新账号写入', async () => {
  adoptUserScope('edit-clear-owner-a')
  const f = setup()
  const backing = memoryStorage()
  let failClear = false, writes = 0, notifications = 0
  const clearFailure = Object.assign(new Error('canonical removal failed'), { code: 'WRITE_FAILED' })
  const storage = {
    getItem: backing.getItem,
    setItemDurable: (key: string, value: string): StorageWriteResult => { writes++; return backing.setItemDurable(key, value) },
    removeItem: (key: string) => { if (failClear) throw clearFailure; backing.removeItem(key) },
  }
  const store = createEditResends({ storage, requestId: () => 'stable-clear-rewind', rollback: async (...args) => { f.rollbacks.push(args); return receipt(...args) }, send: f.sends.send })
  const stop = onUserScopeChange(() => { notifications++; assert.deepEqual(store.operations.value, []) })
  try {
    const old = store.capture('old-input', 'edit-draft', 'source-agent', checkpointId, f.intent)
    const saved = backing.getItem(EDIT_RESEND_DRAFT_KEY), previousWrites = writes
    failClear = true
    assert.doesNotThrow(() => clearUserScope()); assert.equal(notifications, 1)
    assert.deepEqual(store.operations.value, []); assert.equal(store.storageError.value, clearFailure); assert.equal(store.pendingStorageAction.value, 'clear')
    assert.doesNotThrow(() => adoptUserScope('edit-clear-owner-b')); assert.equal(notifications, 2)
    const next = f.sends.capture('new-edit-draft', 1, { ...f.snapshot, sourceText: 'OWNER B DRAFT', content: 'OWNER B DRAFT' })
    assert.throws(() => store.capture('new-input', 'new-edit-draft', 'source-agent', checkpointId, next), error => error === clearFailure)
    assert.equal(writes, previousWrites); assert.equal(backing.getItem(EDIT_RESEND_DRAFT_KEY), saved); assert.deepEqual(store.operations.value, [])
    await assert.rejects(store.send(old), { name: 'AbortError' }); assert.equal(f.rollbacks.length, 0)
    failClear = false
    assert.equal(store.retryStorage(), true); assert.equal(store.storageError.value, null); assert.equal(store.pendingStorageAction.value, null)
    assert.equal(backing.getItem(EDIT_RESEND_DRAFT_KEY), null)
    store.capture('new-input', 'new-edit-draft', 'source-agent', checkpointId, next)
    assert.equal(JSON.parse(backing.getItem(EDIT_RESEND_DRAFT_KEY)!).owner, 'edit-clear-owner-b')
  } finally { stop(); store.dispose(); f.store.dispose() }
})

test('回退后原编辑器消失，完整稿与阶段仍保留；重试固定ID/config且不再次回退', async () => {
  adoptUserScope('edit-owner')
  const f = setup()
  try {
    const operation = f.store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    assert.equal(f.store.operations.value.length, 1, '首次await前保存独立编辑稿')
    await assert.rejects(f.store.send(operation), /accepted response lost/)
    assert.equal(operation.rewound, true)
    assert.equal(operation.phase, 'failed')
    assert.equal(operation.intent.snapshot.sourceText, f.snapshot.sourceText)
    f.snapshot.overrides.model_id = 'later-selection'
    f.failChat(false)
    await f.store.send(operation)
    assert.equal(f.rollbacks.length, 1)
    assert.equal(f.posts.length, 2)
    assert.deepEqual(f.posts[1][1].metadata, f.snapshot.metadata)
    assert.deepEqual(f.posts[0], f.posts[1])
    assert.equal(f.store.operations.value.length, 0)
    assert.equal(f.storage.getItem(EDIT_RESEND_DRAFT_KEY), null)
  } finally { f.store.dispose() }
})

test('刷新恢复同账号的编辑稿和已发送阶段，只读查询原请求ID', async () => {
  adoptUserScope('edit-refresh-owner')
  const observations: string[][] = []
  const f = setup(memoryStorage(), async (...args) => { observations.push(args); return { status: 'already_delivered' } })
  const media = {
    async save(image: StoredUserImage) { return image },
    async load(): Promise<StoredUserImage> { throw new Error('original attachment has gone') },
    async remove() {},
  }
  f.intent.snapshot.images = [{
    id: 'original-image', name: 'original.png', media_type: 'image/png',
    draftRef: { owner: 'edit-refresh-owner', id: 'original-image', mediaType: 'image/png', bytes: 3 },
  }]
  let restored: ReturnType<typeof createEditResends> | undefined
  try {
    const original = createEditResends({ storage: f.storage, requestId: () => 'original-rewind',
      media: { ...media, async load(image) { return image } },
      rollback: async (...args) => { f.rollbacks.push(args); return receipt(...args) }, send: f.sends.send })
    const operation = original.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    try { await assert.rejects(original.send(operation), /accepted response lost/) }
    finally { original.dispose() }
    restored = createEditResends({ storage: f.storage, requestId: () => 'unexpected-rewind-id', media,
      rollback: async () => { throw new Error('unexpected rewind') }, send: f.sends.send })
    assert.equal(restored.operations.value.length, 1)
    const recovered = restored.operations.value[0]
    assert.deepEqual(recovered.intent.snapshot.overrides.runtime_overrides?.permission, f.snapshot.overrides.runtime_overrides.permission)
    assert.equal(recovered.intent.snapshot.sourceText, f.snapshot.sourceText)
    assert.equal(recovered.intent.requestId, operation.intent.requestId)
    assert.equal(recovered.rollbackRequestId, operation.rollbackRequestId)
    assert.equal(recovered.rewound, true)
    f.failChat(false)
    await restored.send(recovered)
    assert.equal(f.rollbacks.length, 1)
    assert.equal(f.posts.length, 1)
    assert.deepEqual(observations, [['source', operation.intent.requestId]])
  } finally { f.store.dispose(); restored?.dispose() }
})

test('旧稿须匹配引擎声明的来源和边界，绑定后刷新仍使用两份原请求号', async () => {
  adoptUserScope('edit-legacy-pending-owner')
  const f = setup()
  let restored: ReturnType<typeof createEditResends> | undefined
  let reloaded: ReturnType<typeof createEditResends> | undefined
  try {
    const original = f.store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    const saved = JSON.parse(f.storage.getItem(EDIT_RESEND_DRAFT_KEY)!)
    delete saved.operations[0].checkpointId
    saved.operations[0].toSeq = 0
    f.storage.setItem(EDIT_RESEND_DRAFT_KEY, JSON.stringify(saved))
    restored = f.createStore()
    const oldDraft = restored.operations.value[0]
    const boundary = { sourceRequestId: 'old-input', sourceAgentId: 'source-agent', sessionId: 'source',
      rewindToSeq: 0, rewindCheckpointId: checkpointId }
    for (const mismatch of [
      { sourceRequestId: 'unrelated-input' }, { sourceAgentId: 'unrelated-agent' },
      { sessionId: 'unrelated-session' }, { rewindToSeq: 8 }, { rewindCheckpointId: ' ' },
    ]) {
      assert.equal(restored.attachCheckpoint(oldDraft, { ...boundary, ...mismatch }), false)
    }
    await assert.rejects(restored.send(oldDraft), /可回退的执行边界/)
    assert.equal(oldDraft.intent.snapshot.sourceText, f.snapshot.sourceText)
    assert.equal(oldDraft.checkpointId, undefined)
    assert.deepEqual(f.rollbacks, [])
    assert.deepEqual(f.posts, [])
    const durableWrite = f.storage.setItemDurable
    f.storage.setItemDurable = () => ({ status: 'failed', code: 'WRITE_FAILED' })
    assert.throws(() => restored!.attachCheckpoint(oldDraft, boundary), /无法保存编辑重发草稿/)
    assert.equal(oldDraft.checkpointId, undefined)
    assert.equal(oldDraft.legacyToSeq, 0)
    f.storage.setItemDurable = durableWrite
    assert.equal(restored.attachCheckpoint(oldDraft, boundary), true)

    reloaded = f.createStore()
    const migrated = reloaded.operations.value[0]
    assert.equal(migrated.checkpointId, checkpointId)
    assert.equal(migrated.legacyToSeq, undefined)
    assert.equal(migrated.rollbackRequestId, original.rollbackRequestId)
    assert.equal(migrated.intent.requestId, original.intent.requestId)
    f.failChat(false)
    await reloaded.send(migrated)
    assert.deepEqual(f.rollbacks, [['source', checkpointId, original.rollbackRequestId]])
    assert.equal(f.posts[0][1].request_id, original.intent.requestId)
  } finally { f.store.dispose(); restored?.dispose(); reloaded?.dispose() }
})

test('旧稿已回退且发送回执丢失时，刷新后只观察原消息请求号', async () => {
  adoptUserScope('edit-legacy-rewound-owner')
  const observations: string[][] = []
  const f = setup(memoryStorage(), async (...args) => { observations.push(args); return { status: 'already_delivered' } })
  let restored: ReturnType<typeof createEditResends> | undefined
  try {
    const original = f.store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    const saved = JSON.parse(f.storage.getItem(EDIT_RESEND_DRAFT_KEY)!)
    delete saved.operations[0].checkpointId
    saved.operations[0].toSeq = 0
    saved.operations[0].rewound = true
    saved.operations[0].intent.attempted = true
    f.storage.setItem(EDIT_RESEND_DRAFT_KEY, JSON.stringify(saved))
    restored = f.createStore()
    const oldDraft = restored.operations.value[0]
    assert.equal(oldDraft.checkpointId, undefined)
    assert.equal(oldDraft.rollbackRequestId, original.rollbackRequestId)
    await restored.send(oldDraft)
    assert.deepEqual(f.rollbacks, [])
    assert.deepEqual(f.posts, [])
    assert.deepEqual(observations, [['source', original.intent.requestId]])
  } finally { f.store.dispose(); restored?.dispose() }
})

test('回退响应失败保留原稿且不发送，重试沿用同一个回退ID', async () => {
  adoptUserScope('edit-rollback-owner')
  const f = setup()
  try {
    f.failRollback(true)
    const operation = f.store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    await assert.rejects(f.store.send(operation), /rollback response lost/)
    assert.equal(operation.rewound, false)
    assert.equal(f.posts.length, 0)
    assert.equal(operation.intent.snapshot.sourceText, f.snapshot.sourceText)
    f.failRollback(false); f.failChat(false)
    await f.store.send(operation)
    assert.equal(f.rollbacks.length, 2)
    assert.deepEqual(f.rollbacks, [
      ['source', checkpointId, operation.rollbackRequestId],
      ['source', checkpointId, operation.rollbackRequestId],
    ])
  } finally { f.store.dispose() }
})

test('同一操作双击共用在途，退出/账号变化清私有稿并阻止旧回退结果继续发送', async () => {
  adoptUserScope('edit-scope-owner')
  const f = setup()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const store = createEditResends({ storage: f.storage, requestId: () => 'stable-rollback', rollback: async (...args) => { await gate; return receipt(...args) }, send: f.sends.send })
  try {
    const operation = store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    const first = store.send(operation)
    assert.equal(store.send(operation), first)
    const rejected = assert.rejects(first, error => (error as DOMException).name === 'AbortError')
    clearUserScope(); adoptUserScope('new-owner')
    release(); await rejected
    assert.equal(f.posts.length, 0)
    assert.deepEqual(store.operations.value, [])
    assert.equal(f.storage.getItem(EDIT_RESEND_DRAFT_KEY), null)
  } finally { f.store.dispose(); store.dispose() }
})

test('不同账号冷启动不恢复别人的私有稿，缓存不含模型原始配置或凭据', () => {
  adoptUserScope('edit-safe-owner')
  const f = setup()
  let restored: ReturnType<typeof createEditResends> | undefined
  try {
    ;(f.intent.snapshot.overrides as any).model_config = { api_key: 'must-not-cache' }
    ;(f.intent.snapshot.overrides.runtime_overrides as any).token = 'must-not-cache'
    f.store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    const saved = f.storage.getItem(EDIT_RESEND_DRAFT_KEY)!
    assert.ok(!saved.includes('must-not-cache'))
    f.store.dispose()
    adoptUserScope('different-owner')
    restored = f.createStore()
    assert.deepEqual(restored.operations.value, [])
    assert.equal(f.storage.getItem(EDIT_RESEND_DRAFT_KEY), null)
  } finally { f.store.dispose(); restored?.dispose() }
})

test('草稿无法持久化时不执行回退或发送', async () => {
  adoptUserScope('edit-quota-owner')
  const storage = memoryStorage()
  storage.setItemDurable = () => ({ status: 'failed', code: 'WRITE_FAILED' })
  const f = setup(storage)
  try {
    assert.throws(() => f.store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent), /无法保存编辑重发草稿/)
    await assert.rejects(f.store.send(f.store.operations.value[0]), /无法保存编辑重发草稿/)
    assert.equal(f.rollbacks.length, 0)
    assert.equal(f.posts.length, 0)
  } finally { f.store.dispose() }
})

test('回退没有明确完成凭证时保留稿与未回退阶段，不继续发送', async () => {
  adoptUserScope('edit-no-receipt-owner')
  const f = setup()
  const store = createEditResends({ storage: f.storage, requestId: () => 'stable-rewind', rollback: async () => ({ status: 'rewound', seq: 9 }) as RewindSessionFromCheckpointResponse, send: f.sends.send })
  try {
    const operation = store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
    await assert.rejects(store.send(operation), /完成凭证/)
    assert.equal(operation.rewound, false)
    assert.equal(f.posts.length, 0)
    assert.equal(store.operations.value[0].intent.snapshot.sourceText, f.snapshot.sourceText)
  } finally { f.store.dispose(); store.dispose() }
})

test('完成凭证必须匹配原会话、请求和成功状态，也拒绝额外字段', async () => {
  adoptUserScope('edit-mismatch-owner')
  for (const mismatch of [{ request_id: 'other' }, { session_id: 'other' }, { status: 'accepted' }, { to_seq: 1 }]) {
    const f = setup()
    const store = createEditResends({ storage: f.storage, requestId: () => 'stable-rewind',
      rollback: async (...args) => { const result = receipt(...args); return { ...result, ...mismatch } as RewindSessionFromCheckpointResponse }, send: f.sends.send })
    try {
      const operation = store.capture('old-input', 'explicit-edit-draft', 'source-agent', checkpointId, f.intent)
      await assert.rejects(store.send(operation), /完成凭证/)
      assert.equal(operation.rewound, false)
      assert.equal(f.posts.length, 0)
    } finally { f.store.dispose(); store.dispose() }
  }
})

test('桌面cache读值相同不能冒充写盘成功，明确失败ACK必须阻止破坏性回退', () => {
  adoptUserScope('edit-durable-owner')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const cache = new Map<string, string>()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { anywhereDesktop: {
    storageGet: (key: string) => cache.get(key) ?? null,
    storageSet: (key: string, value: string) => { cache.set(key, value); return { status: 'failed', code: 'WRITE_FAILED' } },
    storageRemove: (key: string) => { cache.delete(key); return { status: 'persisted' } },
  } } })
  const f = setup()
  const store = createEditResends({ storage: appStorage, requestId: () => 'stable-rewind', rollback: async (...args) => { f.rollbacks.push(args); return receipt(...args) }, send: f.sends.send })
  try {
    assert.throws(() => store.capture('old-input', 'edit-draft', 'source-agent', checkpointId, f.intent), /无法保存编辑重发草稿/)
    assert.equal(f.rollbacks.length, 0)
  } finally {
    store.dispose(); f.store.dispose()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else delete (globalThis as Record<string, unknown>).window
  }
})

test('图片与编辑记录可靠保存后才回退，图片失败保留原稿且不回退', async () => {
  adoptUserScope('edit-image-owner')
  const f = setup(), image: StoredUserImage = { id: 'image-stable', name: 'paste.png', media_type: 'image/png', data: 'data:image/png;base64,AQD/' }
  let fail = true
  const bytes = new Map<string, string>()
  const media = {
    async save(value: StoredUserImage) {
      if (fail) throw new Error('fixture media write failed')
      bytes.set('private-ref', value.data!)
      return { ...value, draftRef: { owner: 'edit-image-owner', id: 'private-ref', mediaType: 'image/png', bytes: 3 } }
    },
    async load(value: StoredUserImage) { return { ...value, data: value.draftRef ? bytes.get(value.draftRef.id) : value.data } },
    async remove() {},
  }
  const store = createEditResends({ storage: f.storage, requestId: () => 'stable-image-rollback', media,
    rollback: async (...args) => {
      const persisted = f.storage.getItem(EDIT_RESEND_DRAFT_KEY)!
      assert.ok(persisted.includes('private-ref'))
      assert.ok(!persisted.includes('base64') && !persisted.includes('AQD/'))
      f.rollbacks.push(args); return receipt(...args)
    }, send: async () => { throw new Error('fixture post failed') } })
  try {
    const intent = f.sends.capture('image-draft', 1, { ...f.snapshot, images: [image] })
    const operation = store.capture('old-input', 'image-draft', 'source-agent', checkpointId, intent)
    await assert.rejects(store.send(operation), /media write failed/)
    assert.equal(f.rollbacks.length, 0)
    assert.equal(operation.intent.snapshot.images[0].data, image.data)
    fail = false
    await assert.rejects(store.send(operation), /post failed/)
    assert.equal(f.rollbacks.length, 1)
    assert.equal(operation.rewound, true)
    assert.equal(operation.intent.snapshot.images[0].id, 'image-stable')
    assert.equal(operation.intent.snapshot.images[0].data, image.data)
  } finally { store.dispose(); f.store.dispose() }
})

test('无preset的旧完整AI权限声明经编辑重发持久恢复和重试不丢字段', async () => {
  adoptUserScope('custom-permission-owner')
  const storage = memoryStorage()
  const permission = { name: 'ai_review', presence: 'attended' as const, attitude: 'ai_review' as const,
    paths: { write: { allow: ['*'], deny: ['/private'] }, read: { deny: ['/private'] } },
    description: 'Historical AI approval', rules: [{ tools: 'Bash', decision: 'ask' as const, match: { command_contains: 'deploy' } }] }
  const calls: unknown[] = []
  let fail = true
  let serial = 0
  const sends = createSendIntents({ requestId: () => `custom-${++serial}`, create: async () => ({ id: 'unused' }), images: async () => [],
    chat: async (_sid, _input, overrides) => { calls.push(overrides); if (fail) throw new Error('lost reply'); return { status: 'already_delivered' } },
  })
  const createStore = () => createEditResends({ storage, requestId: () => `rewind-${++serial}`,
    rollback: async (...args) => receipt(...args), send: sends.send })
  const first = createStore()
  let restored: ReturnType<typeof createStore> | undefined
  try {
    const intent = sends.capture('custom-draft', 1, { sessionId: 'source', sourceText: '编辑稿', content: '编辑稿', images: [],
      selectionVersion: 1, workspaceChoiceVersion: 1, overrides: { model_id: "selected-model", thinking: "off", runtime_overrides: { permission } } })
    const operation = first.capture('old-input', 'custom-draft', 'source-agent', checkpointId, intent)
    await assert.rejects(first.send(operation), /lost reply/)
    first.dispose()
    restored = createStore()
    const recovered = restored.operations.value[0]
    assert.deepEqual(recovered.intent.snapshot.overrides.runtime_overrides?.permission, permission)
    assert.equal(recovered.intent.requestId, operation.intent.requestId)
    fail = false
    await restored.send(recovered)
    assert.deepEqual(calls[1], calls[0], '恢复重试继续发送同一完整源声明')
  } finally { first.dispose(); restored?.dispose() }
})
