import assert from 'node:assert/strict'
import test from 'node:test'
import { createRenderer, defineComponent, ref, watch } from 'vue'
import { usePendingUserImages } from '../src/composables/usePendingUserImages'
import { createSendIntents } from '../src/composables/sendIntent'
import { storedImagesToRequest } from '../src/types/userImages'
import { adoptUserScope, clearUserScope } from '../src/utils/userScope'
import type { BrowserAnnotationInput } from '../src/types/browserAnnotations'

const MiB = 1024 * 1024
const data = 'data:image/png;base64,QQ=='
const image = (name = 'clipboard.png', size = 1, type = 'image/png') => ({ name, size, type }) as File

function setup() {
  const readers: ControlledReader[] = [], revoked: string[] = []
  const OriginalReader = globalThis.FileReader
  const createObjectURL = URL.createObjectURL, revokeObjectURL = URL.revokeObjectURL
  class ControlledReader {
    result: string | null = null
    error: Error | null = null
    onload?: () => void
    onerror?: () => void
    onabort?: () => void
    readAsDataURL() { readers.push(this) }
    abort() { this.onabort?.() }
    deliver(value = data) { this.result = value; this.onload?.() }
    fail() { this.error = new Error('fixture image read failure'); this.onerror?.() }
  }
  globalThis.FileReader = ControlledReader as unknown as typeof FileReader
  let blobs = 0
  URL.createObjectURL = () => `blob:fixture-${++blobs}`
  URL.revokeObjectURL = (url) => { revoked.push(url) }
  const owner = ref('session-A/draft-1')
  let pending!: ReturnType<typeof usePendingUserImages>
  const renderer = createRenderer<any, any>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
    parentNode: () => null, nextSibling: () => null,
  })
  const app = renderer.createApp(defineComponent({ setup() {
    pending = usePendingUserImages(() => owner.value)
    return () => null
  } }))
  app.mount({})
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  return { pending, owner, readers, revoked, unmount, cleanup() {
    unmount()
    globalThis.FileReader = OriginalReader
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
  } }
}

test('annotation和普通图片共用额度、UUID绑定经草稿替换保持，账号变化清除私有截图', async () => {
  const f = setup()
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const annotation = (n: number): BrowserAnnotationInput => ({ id: id(n), imageId: id(n + 100), source: { tabId: 'tab', url: 'https://example.test', generation: 1 }, descriptor: 'button', comment: `comment-${n}`, image: { id: id(n + 100), name: 'capture.png', media_type: 'image/png', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' } })
  try {
    adoptUserScope('annotation-A')
    const batch = f.pending.addFiles(Array.from({ length: 9 }, () => image()))
    f.pending.addAnnotation(annotation(1))
    assert.throws(() => f.pending.addAnnotation(annotation(2)), /10/)
    for (const reader of f.readers) reader.deliver()
    await batch
    const saved = f.pending.snapshot()
    assert.equal(saved.length, 10)
    assert.equal(saved[0].annotation?.id, id(1))
    f.owner.value = 'session-B/draft-2'; f.pending.replace([])
    assert.equal(f.pending.snapshot().length, 0)
    f.owner.value = 'session-A/draft-1'; f.pending.replace(saved)
    assert.equal(f.pending.snapshot()[0].annotation?.comment, 'comment-1')
    assert.throws(() => f.pending.addAnnotation(annotation(1)), /Duplicate/)
    f.pending.remove(id(101))
    assert.equal(f.pending.snapshot().length, 9)
    f.pending.addAnnotation(annotation(2))
    adoptUserScope('annotation-B')
    assert.deepEqual(f.pending.snapshot(), [])
  } finally { f.cleanup(); clearUserScope() }
})

test('读取期间换草稿、替换图片或清空均取消旧导入，不把旧额度提示交给新草稿', async () => {
  const f = setup()
  try {
    for (const invalidate of [
      () => { f.owner.value = 'session-A/draft-2' },
      () => { f.owner.value = 'session-B/draft-2' },
      () => { f.owner.value = 'session-C/draft-3'; f.owner.value = 'session-B/draft-2' },
      () => f.pending.replace([{ id: 'B', name: 'B.png', data }]),
      () => f.pending.clear(),
    ]) {
      const start = f.readers.length
      const importA = f.pending.addFiles([image('A-private.png'), image('too-large.png', 21 * MiB)])
      invalidate()
      f.readers[start].deliver()
      const result = await importA
      assert.equal(result.added, 0)
      assert.equal(result.rejected, 0, '取消的旧导入不产生限额提示')
      assert.equal(result.cancelled, true)
      assert.ok(!f.pending.snapshot().some(item => item.name === 'A-private.png'))
    }
  } finally { f.cleanup() }
})

test('账号变化和组件卸载使延迟读取失效且释放已有预览', async () => {
  const f = setup()
  try {
    adoptUserScope('image-owner-A')
    const first = f.pending.addFiles([image()])
    f.readers[0].deliver()
    await first
    const oldAccount = f.pending.addFiles([image('private-A.png')])
    adoptUserScope('image-owner-B')
    f.readers[1].fail()
    assert.equal((await oldAccount).cancelled, true)
    assert.deepEqual(f.pending.snapshot(), [])
    assert.deepEqual(f.revoked, ['blob:fixture-1'])
    const oldView = f.pending.addFiles([image('private-B.png')])
    f.unmount()
    f.readers[2].deliver()
    assert.equal((await oldView).cancelled, true)
    assert.deepEqual(f.pending.snapshot(), [])
  } finally { f.cleanup(); clearUserScope() }
})

test('两批并发各六张共用十张额度，截图仍可合法导入', async () => {
  const f = setup()
  try {
    const first = f.pending.addFiles(Array.from({ length: 6 }, (_, i) => image(`paste-${i}.png`)))
    const second = f.pending.addFiles(Array.from({ length: 6 }, (_, i) => image(`screenshot-${i}.png`)))
    assert.equal(f.readers.length, 10)
    for (const reader of f.readers) reader.deliver()
    assert.deepEqual(await first, { added: 6, rejected: 0, cancelled: false })
    assert.deepEqual(await second, { added: 4, rejected: 2, cancelled: false })
    assert.equal(f.pending.snapshot().length, 10)
    assert.equal(f.pending.requestImages().length, 10)
  } finally { f.cleanup() }
})

test('单张与总字节额度包含在途导入，失败后额度可重用且不泄漏预览', async () => {
  const f = setup()
  try {
    const large = f.pending.addFiles([image('one', 20 * MiB), image('two', 20 * MiB), image('oversize', 21 * MiB)])
    const next = f.pending.addFiles([image('three', 10 * MiB), image('over-total', 1)])
    assert.equal(f.readers.length, 3)
    const failed = assert.rejects(large, /fixture image read failure/)
    f.readers[0].deliver()
    f.readers[1].fail()
    f.readers[2].deliver()
    await failed
    assert.deepEqual(await next, { added: 1, rejected: 1, cancelled: false })
    assert.equal(f.pending.snapshot().length, 1)
    assert.equal(f.revoked.length, 0, '失败批次不创建部分预览')
    const retry = f.pending.addFiles(Array.from({ length: 9 }, (_, i) => image(`retry-${i}`)))
    for (const reader of f.readers.slice(3)) reader.deliver()
    assert.equal((await retry).added, 9)
    assert.equal(f.pending.snapshot().length, 10)
  } finally { f.cleanup() }
})

test('恢复的持久图片与位置图片保留身份，取消释放额度后目标草稿可继续导入', async () => {
  const f = setup()
  try {
    const discarded = f.pending.addFiles(Array.from({ length: 10 }, () => image()))
    const restored = [
      { id: 'persisted', name: 'saved.png', media_type: 'image/png', data },
      { id: 'device-image', name: 'remote.png', location: { deviceId: 'fixture-device', path: '/fixture/remote.png' } },
    ]
    f.pending.replace(restored)
    for (const reader of f.readers) reader.deliver()
    assert.equal((await discarded).cancelled, true)
    assert.deepEqual(f.pending.snapshot().map(item => item.id), ['persisted', 'device-image'])
    const legal = f.pending.addFiles([image('clipboard-screenshot.png')])
    f.readers[10].deliver()
    assert.equal((await legal).added, 1)
    assert.deepEqual(f.pending.snapshot().slice(0, 2).map(item => item.id), ['persisted', 'device-image'])
    f.pending.remove('persisted')
    assert.equal(f.pending.hasImages.value, true)
  } finally { f.cleanup() }
})

test('全拒、失败和取消导入不改变草稿版本及丢回包重试身份，合法新增才产生新身份', async () => {
  const f = setup()
  let revision = 0, serial = 0
  const requestIds: string[] = []
  const stop = watch(f.pending.images, () => { revision++ }, { deep: true, flush: 'sync' })
  const queue = createSendIntents({
    requestId: () => `request-${++serial}`,
    create: async () => ({ id: 'unused' }),
    images: storedImagesToRequest,
    chat: async (_sessionId, input) => {
      requestIds.push(input.request_id)
      throw new Error('accepted response lost')
    },
  })
  const retry = () => queue.send(queue.capture('draft', revision, {
    sourceText: '同一条待重试消息', content: '同一条待重试消息', sessionId: 'session-A',
    images: f.pending.snapshot(), selectionVersion: 0, overrides: {}, workspaceChoiceVersion: 0,
  }))
  try {
    await assert.rejects(retry(), /accepted response lost/)
    const firstId = requestIds[0]
    const rejected = await f.pending.addFiles([image('too-large.png', 21 * MiB)])
    assert.deepEqual(rejected, { added: 0, rejected: 1, cancelled: false })
    assert.equal(revision, 0, '全拒导入没有改变草稿')
    await assert.rejects(retry(), /accepted response lost/)
    const failedImport = assert.rejects(f.pending.addFiles([image('unreadable.png')]), /fixture image read failure/)
    f.readers[0].fail()
    await failedImport
    assert.equal(revision, 0, '读取失败没有改变草稿')
    await assert.rejects(retry(), /accepted response lost/)
    const cancelledImport = f.pending.addFiles([image('cancelled.png')])
    f.owner.value = 'session-B/draft-2'
    f.owner.value = 'session-A/draft-1'
    f.readers[1].deliver()
    assert.equal((await cancelledImport).cancelled, true)
    assert.equal(revision, 0, '读取取消没有改变草稿')
    await assert.rejects(retry(), /accepted response lost/)
    assert.deepEqual(requestIds, [firstId, firstId, firstId, firstId])
    const legalImport = f.pending.addFiles([image('legal.png')])
    f.readers[2].deliver()
    assert.equal((await legalImport).added, 1)
    assert.equal(revision, 1, '合法新增必须产生新草稿版本')
    await assert.rejects(retry(), /accepted response lost/)
    assert.notEqual(requestIds[4], firstId)
  } finally { stop(); f.cleanup() }
})
