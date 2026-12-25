import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import { userMessageEditDraft } from '../src/components/chat/userMessageEditDraft'
import { attachmentBlocksOf } from '../src/view/contentAdapter'
import { extractFileRefs } from '../src/utils/editorParser'
import type { MessageItem } from '../src/api'
import type { StoredUserImage } from '../src/types/userImages'
import * as scope from '../src/utils/userScope'
import { imageLimitHint, usePendingUserImages } from '../src/composables/usePendingUserImages'
import { clockLabel } from '../src/view/panelViews'
import * as browserAnnotations from '../src/utils/browserAnnotations'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')

async function mountEditor(messageId = 'message-A', blocks: MessageItem['blocks'] = [{ type: 'text', text: 'EDIT-DRAFT' }], metadata?: Record<string, unknown>, options: {
  startEditing?: boolean; editable?: boolean; withdrawable?: boolean | Readonly<Vue.Ref<boolean>>;
} = {}) {
  let trigger!: (event: string, ...args: unknown[]) => void
  let text = ''
  let previews: Array<{ id: string; name: string; src: string }> = []
  const resends: Array<{ text: string; attachments: { images: StoredUserImage[]; revision: number } }> = []
  const targets: Array<{
    sessionId: string; messageId: string; scopeVersion: number; editVersion: number; draftVersion: number;
    isCurrent(): boolean; insertFile(deviceId: string, path: string, isDir: boolean): void;
  }> = []
  const Input = Vue.defineComponent({ props: ['modelText', 'images'], emits: ['attach', 'send', 'update:modelText', 'remove-image'], setup(props, { emit, expose }) {
    trigger = emit
    expose({ focus() {}, insertFile(deviceId: string, path: string) { emit('update:modelText', props.modelText + `[file](file://${deviceId}${path})`) } })
    return () => { text = props.modelText; previews = props.images; return null }
  } })
  const Empty = Vue.defineComponent(() => () => null)
  const Action = Vue.defineComponent({ props: ['title', 'disabled'], emits: ['action'], setup(props, { emit }) {
    return () => Vue.h('button', { 'aria-label': props.title, disabled: props.disabled, onClick: () => { if (!props.disabled) emit('action') } })
  } })
  let withdrawals = 0
  const modules: Record<string, unknown> = {
    "../../composables/useLocale": testLocale, "../composables/useLocale": testLocale,
    vue: Vue, '../../icons/element': { Close: Empty, EditPen: Empty },
    './userMessageEditDraft': { userMessageEditDraft }, './ChatInput.vue': Input,
    './UserMessageActionButton.vue': Action, './UserMessageCopyButton.vue': Empty,
    './WithdrawIcon.vue': Empty, './ChatIcon.vue': Empty,
    '../../utils/userScope': scope,
    '../../utils/browserAnnotations': browserAnnotations,
    'element-plus/es/components/index.mjs': { ElMessage: { warning() {}, error() {} } },
    '../../composables/usePendingUserImages': { imageLimitHint, usePendingUserImages },
    '../../view/panelViews': { clockLabel },
  }
  const source = readFileSync(new URL('../src/components/chat/UserMessageEditor.vue', import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: 'inline-attachment', inlineTemplate: true })
  const compiled = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module: ${name}`)
    return modules[name]
  }, module, module.exports)
  interface HostNode { tag: string; props: Record<string, any>; parent: HostNode | null; children: HostNode[] }
  const node = (tag = ''): HostNode => ({ tag, props: {}, parent: null, children: [] })
  function remove(child: HostNode) {
    if (!child.parent) return
    child.parent.children.splice(child.parent.children.indexOf(child), 1)
    child.parent = null
  }
  const renderer = Vue.createRenderer<HostNode, HostNode>({
    createElement: node, createText: node, createComment: node,
    setText() {}, setElementText() {}, patchProp(node, key, _old, value) { node.props[key] = value },
    insert(child, parent, anchor) {
      remove(child)
      const index = anchor ? parent.children.indexOf(anchor) : parent.children.length
      parent.children.splice(index, 0, child); child.parent = parent
    }, remove,
    parentNode: child => child.parent,
    nextSibling: child => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
  })
  const app = renderer.createApp(module.exports.default, { editable: options.editable ?? true, sessionId: 'session-A',
    msg: { message_id: messageId, blocks, metadata }, withdrawable: options.withdrawable,
    onWithdraw: () => { withdrawals++ },
    onAttach: (target: typeof targets[number]) => targets.push(target),
    onResend: (text: string, attachments: typeof resends[number]['attachments']) => resends.push({ text, attachments }),
  })
  app.config.globalProperties.$t = testLocale.t;
  const root = node()
  const editor = app.mount(root) as unknown as { startEdit(): void; cancelEdit(): void }
  if (options.startEditing !== false) editor.startEdit()
  await Vue.nextTick()
  function buttons(parent: HostNode): HostNode[] {
    return [...(parent.tag === 'button' && parent.props['aria-label'] === testLocale.t('chat.message.withdraw') ? [parent] : []), ...parent.children.flatMap(buttons)]
  }
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  return { editor, targets, resends, previews: () => previews, trigger: (event: string, ...args: unknown[]) => trigger(event, ...args), text: () => text,
    withdrawButtons: () => buttons(root), withdrawals: () => withdrawals, unmount }
}

test('真实UserMessageEditor跟随只读授权ref动态false→true→false且旧动作不能撤回', async () => {
  const allowed = Vue.ref(false)
  const f = await mountEditor('unread', [{ type: 'text', text: '同一条未读消息' }], undefined, {
    startEditing: false, editable: false, withdrawable: Vue.computed(() => allowed.value),
  })
  try {
    assert.equal(f.withdrawButtons().length, 0, 'false ref不能因对象truthy显示撤回')
    allowed.value = true; await Vue.nextTick()
    assert.equal(f.withdrawButtons().length, 1)
    const staleAction = f.withdrawButtons()[0].props.onClick as () => void
    staleAction(); assert.equal(f.withdrawals(), 1)
    allowed.value = false; await Vue.nextTick()
    assert.equal(f.withdrawButtons().length, 0)
    staleAction(); assert.equal(f.withdrawals(), 1, '撤销授权后旧按钮动作也不能继续触发撤回')
  } finally { f.unmount() }
})

test('真实UserMessageEditor保留静态boolean授权语义', async () => {
  for (const allowed of [undefined, false, true]) {
    const f = await mountEditor('unread', undefined, undefined, { startEditing: false, editable: false, withdrawable: allowed })
    try { assert.equal(f.withdrawButtons().length, allowed === true ? 1 : 0) }
    finally { f.unmount() }
  }
})

test('inline编辑器生产明确附件目标，回送只修改自身且一次确认后失效', async () => {
  const f = await mountEditor()
  try {
    f.trigger('attach')
    const target = f.targets[0]
    assert.equal(target.sessionId, 'session-A')
    assert.equal(target.messageId, 'message-A')
    assert.equal(target.scopeVersion, scope.userScopeVersion())
    assert.equal(target.isCurrent(), true)
    target.insertFile('device-A', '/fixture/picked.txt', false)
    await Vue.nextTick()
    assert.equal(f.text(), 'EDIT-DRAFT[file](file://device-A/fixture/picked.txt)')
    assert.equal(target.isCurrent(), false)
    target.insertFile('device-A', '/fixture/repeated.txt', false)
    await Vue.nextTick()
    assert.equal(f.text(), 'EDIT-DRAFT[file](file://device-A/fixture/picked.txt)')
  } finally { f.unmount() }
})

test('取消重开、修改稿件、提交、账号变化、卸载均使旧目标失效', async () => {
  for (const change of ['cancel', 'revision', 'send', 'scope', 'unmount']) {
    const f = await mountEditor()
    try {
      f.trigger('attach')
      const target = f.targets[0]
      if (change === 'cancel') { f.editor.cancelEdit(); f.editor.startEdit(); await Vue.nextTick() }
      if (change === 'revision') { f.trigger('update:modelText', 'NEWER-EDIT-DRAFT'); await Vue.nextTick() }
      if (change === 'send') f.trigger('send', 'EDIT-DRAFT')
      if (change === 'scope') scope.adoptUserScope('different-inline-owner')
      if (change === 'unmount') f.unmount()
      assert.equal(target.isCurrent(), false, change)
      target.insertFile('device-A', '/fixture/private-old.txt', false)
      await Vue.nextTick()
      assert.ok(!f.text().includes('private-old.txt'), change)
    } finally { f.unmount() }
  }
})

test('同时编辑两条旧消息，各自的附件回送互不覆盖', async () => {
  const first = await mountEditor('message-A'), second = await mountEditor('message-B')
  try {
    first.trigger('attach'); second.trigger('attach')
    first.targets[0].insertFile('device-A', '/fixture/first.txt', false)
    await Vue.nextTick()
    assert.equal(first.text(), 'EDIT-DRAFT[file](file://device-A/fixture/first.txt)')
    assert.equal(second.text(), 'EDIT-DRAFT')
    second.targets[0].insertFile('device-B', '/fixture/second.txt', false)
    await Vue.nextTick()
    assert.equal(first.text(), 'EDIT-DRAFT[file](file://device-A/fixture/first.txt)')
    assert.equal(second.text(), 'EDIT-DRAFT[file](file://device-B/fixture/second.txt)')
  } finally { first.unmount(); second.unmount() }
})

test('历史图片与普通文件编辑再发保持各自类型，取消重开恢复原附件', async () => {
  const blocks = [
    { type: 'text' as const, text: '混合附件 ' },
    ...attachmentBlocksOf([
      { device_id: 'remote', path: '/fixture/截图 (1).png', filename: '截图 (1).png', mime_type: 'image/png' },
      { location: { deviceId: 'remote', path: '/fixture/report (1).txt' }, filename: 'report (1).txt', mimeType: 'text/plain' },
      // The extension alone must not turn an ordinary file reference into an image input.
      { device_id: 'remote', path: '/fixture/reference.png', filename: 'reference.png' },
    ]),
  ]
  const f = await mountEditor('mixed-attachments', blocks)
  try {
    assert.deepEqual(f.previews().map(image => image.name), ['截图 (1).png'])
    assert.equal(f.previews()[0].src, '/api/files/get?deviceId=remote&path=%2Ffixture%2F%E6%88%AA%E5%9B%BE+%281%29.png')
    const refs = extractFileRefs(f.text())
    assert.deepEqual(refs.map(ref => [ref.deviceId, ref.path]), [
      ['remote', '/fixture/report (1).txt'], ['remote', '/fixture/reference.png'],
    ])
    assert.equal(f.text().includes('截图'), false)
    f.trigger('send', f.text())
    const sent = f.resends[0]
    assert.deepEqual(sent.attachments.images.map(image => ({ name: image.name, media_type: image.media_type, location: image.location })), [{
      name: '截图 (1).png', media_type: 'image/png', location: { deviceId: 'remote', path: '/fixture/截图 (1).png' },
    }])
    assert.equal('previewUrl' in sent.attachments.images[0], false)
    assert.equal(f.previews().length, 1, 'failed sends keep the image draft available')
    f.trigger('remove-image', f.previews()[0].id)
    await Vue.nextTick()
    f.trigger('send', f.text())
    assert.deepEqual(f.resends[1].attachments.images, [])
    f.editor.cancelEdit(); f.editor.startEdit(); await Vue.nextTick()
    assert.equal(f.previews().length, 1, 'reopening restores the original image independently of draft removal')
  } finally { f.unmount() }
})

test('真实历史编辑组件只展示普通图预览，删除某个Tag仅移除它的绑定截图，重开恢复原绑定', async () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const token = browserAnnotations.annotationToken
  const sent = (n: number) => `@annotation[#img${n === 1 ? 1 : 3}|button-${n}|"comment-${n}"|agent:browser]`
  const f = await mountEditor('annotations', [{ type: 'text', text: `${sent(1)} ${sent(2)}` }, ...attachmentBlocksOf([
    { path: '/media/token-0.png', mime_type: 'image/png', device_id: 'remote' },
    { path: '/media/ordinary.png', mime_type: 'image/png', device_id: 'remote' },
    { path: '/media/token-2.png', mime_type: 'image/png', device_id: 'remote' },
  ])])
  try {
    assert.equal(f.text(), `${sent(1)} ${sent(2)}`)
    assert.deepEqual(f.previews().map(image => image.name), ['ordinary.png'])
    f.trigger('update:modelText', sent(2)); await Vue.nextTick()
    f.trigger('send', f.text())
    assert.equal(f.resends[0].attachments.images.filter(image => image.annotation).length, 1, 'only the surviving token binds its screenshot')
    f.editor.cancelEdit(); f.editor.startEdit(); await Vue.nextTick()
    f.trigger('remove-image', f.previews()[0].id); await Vue.nextTick()
    f.trigger('send', f.text())
    assert.equal(f.resends[1].attachments.images.length, 2, 'deleting the preview keeps the token-bound screenshots')
  } finally { f.unmount() }
  void id; void token;
})

test('纯图片历史消息允许无正文重发，并保持全部图片位置和次序', async () => {
  const f = await mountEditor('images-only', attachmentBlocksOf([
    { path: '/fixture/a.jpg', device_id: 'A', filename: 'a.jpg', mime_type: 'image/jpeg' },
    { file_path: '/fixture/b.webp', deviceId: 'B', filename: 'b.webp', mimeType: 'image/webp' },
  ]))
  try {
    assert.equal(f.text(), '')
    assert.deepEqual(f.previews().map(image => image.name), ['a.jpg', 'b.webp'])
    f.trigger('send', '')
    assert.deepEqual(f.resends[0].attachments.images.map(image => image.location), [
      { deviceId: 'A', path: '/fixture/a.jpg' }, { deviceId: 'B', path: '/fixture/b.webp' },
    ])
  } finally { f.unmount() }
})
