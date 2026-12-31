import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import * as resources from '../src/caches/resources'
import * as devices from '../src/caches/devices'
import * as deviceHostSelection from '../src/services/deviceHostSelection'
import * as workspaceSelection from '../src/utils/workspaceSelection'
import * as workspaceBinding from '../src/utils/workspaceBinding'
import * as permissionGroup from '../src/utils/permissionGroup'
import { engineNamespaceKey } from '../src/utils/engineConnections'
import { useModelSelection } from '../src/composables/useModelSelection'
import { createSendIntents, recoverThrough } from '../src/composables/sendIntent'
import { engineErrorMessageKey } from '../src/utils/engineErrorMessage'
import { userScopeVersion } from '../src/utils/userScope'
import { storedImagesToRequest } from '../src/types/userImages'
import type { AvailableModelItem } from '../src/api'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')
const workbenchPanelStub = { panels: Vue.ref([]), activeId: Vue.ref(''), scope: Vue.ref(null), open() {}, close() {}, move() {}, title() {}, rename() {}, location() {}, cancelRestore() {} }
const workbenchStub = { useWorkbenchPanels: () => workbenchPanelStub }
const homeBusStub = { on() {}, emit() {} }
const homeDraftSlotStub = { homeWorkspaceKey: () => 'unbound', ensureHomeDraftSlot: () => `ps_${'0'.repeat(32)}`, clearHomeDraftSlot() {} }

test('首页首次打开即加载后端可选目录与思考档位，无需进入模型设置', async () => {
  const previousAvailable = resources.availableModelsCache.items.value
  const previousModels = resources.modelsCache.items.value
  const previousProviders = resources.providersCache.items.value
  const getAvailable = resources.availableModelsCache.get
  const getModels = resources.modelsCache.get
  const options = [{ id: 'active', model: 'active-model', thinking_options: [{ value: '深', label: '深' }] }] as AvailableModelItem[]
  let loads = 0
  let inputProps: Record<string, any> = {}
  resources.availableModelsCache.set([])
  resources.providersCache.set([])
  resources.modelsCache.set([{ id: 'disabled', model: 'disabled-model', provider_enabled: 0 }] as any)
  resources.availableModelsCache.get = async () => {
    loads++
    resources.availableModelsCache.set(options)
    return options
  }
  resources.modelsCache.get = async () => resources.modelsCache.items.value
  const Empty = Vue.defineComponent(() => () => null)
  const Input = Vue.defineComponent({
    props: ['models', 'thinkingOptions', 'thinkingMode'],
    setup(props) { return () => { inputProps = props; return null } },
  })
  const store = {
    resetDeviceBindingForHome() {}, loadDevices: async () => {}, restoreLastProjectForHome: async () => {},
    isSessionIndependent: true, standaloneDeviceId: '', standaloneDeviceOptions: [],
    currentWorkspaceBinding: null, currentDeviceId: null, currentWorkspace: '',
    workspaceChoiceVersion: 0, workspacePending: false,
  }
  const modules: Record<string, unknown> = {
    "../../composables/useLocale": testLocale, "../composables/useLocale": testLocale,
    vue: Vue,
    'element-plus/es/components/index.mjs': { ElMessage: { error() {}, info() {} } },
    '../services/engineSelection': {
      ensureEngineDirectory: () => ({}), homeEngine: Vue.ref(null), homeEngineChoosing: Vue.ref(false),
      deviceHostState: Vue.ref({ state: 'idle' }), legacySshState: Vue.ref({ state: 'idle' }), engineDirectory: Vue.ref(null),
      retryDeviceHostConnection: () => assert.fail('模型目录加载不应重试设备连接'),
      currentEngineNamespaceKey: () => 'engine-fixture',
    },
    '../services/deviceHostSelection': deviceHostSelection,
    '../utils/engineErrorMessage': { engineErrorMessageKey },
    '../stores/app': { useAppStore: () => store },
    '../api': { sessions: {
      create: async () => assert.fail('首页加载目录不应创建会话'),
      chat: async () => assert.fail('首页加载目录不应发送消息'),
    } },
    '../components/chat/ChatInput.vue': Input,
    '../components/chat/ComposerStatusBar.vue': Empty,
    '../components/chat/DeviceWorkspaceBar.vue': Empty,
    '../components/chat/EnginePicker.vue': Empty,
    '../components/common/AnywhereLogo.vue': Empty,
    '../icons/element': { WarningFilled: Empty },
    '../utils/editorParser': { parseEditorContent() {} },
    '../utils/persistedSelection': { loadPersistedSelection: () => ({ modelId: 'active', thinking: '深' }), savePersistedSelection() {} },
    '../utils/permissionGroup': { normalizePermissionGroupId: () => 'workspace_default' },
    '../composables/useModelSelection': { useModelSelection },
    '../composables/sendIntent': { createSendIntents, recoverThrough },
    '../utils/userScope': { userScopeVersion, userScopeOwner: () => 'user-a', onUserScopeChange: () => () => {} },
    '../types/userImages': { storedImagesToRequest },
    '../composables/useSessionStatus': { refreshSessionStatus() {} },
    '../composables/usePendingUserImages': { usePendingUserImages: () => ({ images: Vue.ref([]), addAnnotation() {}, replace() {}, snapshot: () => [], requestImages: () => [] }) },
    '../utils/browserAnnotations': { annotationFromInput: () => ({}) },
    '../caches/resources': resources,
    '../caches/devices': devices,
    '../utils/workspaceSelection': workspaceSelection,
    '../utils/workspaceBinding': workspaceBinding,
    '../utils/engineConnections': { engineNamespaceKey },
    '../router': { navigateSettingsTab() {} },
    '../utils/useDraftCache': { captureDraftScope: () => null, migrateDraft: () => '', clearDraft() {} },
    '../utils/composerDraftCache': { loadComposerDraftState: async () => null, saveComposerDraftState: async () => true, clearComposerDraftState() {} },
    '../utils/homeDraftSlot': homeDraftSlotStub,
    '../composables/useWorkbenchPanels': workbenchStub,
    '../composables/useEmbeddedBrowser': { browserTabsForSession: () => [], createBrowserTab: async () => null, closeBrowserTab: async () => {} },
    '../caches/browserSettings': { browserEnabled: Vue.ref(false) },
    '../utils/windowEnv': { isDesktopEnv: false },
    // Same shape as the other .vue stubs in this table: the component itself, not a `{ default }` wrapper
    // (the bundled code reads `.default` after __toESM, which would otherwise wrap it once more).
    '../components/common/SplitPane.vue': Vue.defineComponent({ setup(_p, { slots }) {
      return () => Vue.h('div', { class: 'split-pane' }, { default: () => [slots.home?.(), slots.workspace?.()] })
    } }),
    '../composables/useSessionBus': { provideSessionBus: () => homeBusStub, SESSION_BUS_EVENTS: { browserAnnotationCreated: 'browser-annotation-created', browserAnnotationResult: 'browser-annotation-result' } },
    '../components/workspace/SideDock.vue': Vue.defineComponent(() => () => null),
    '../components/workspace/WorkbenchLauncher.vue': Vue.defineComponent(() => () => null),
    '../components/workspace/WorkspacePanel.vue': Vue.defineComponent(() => () => null),
    '../components/workspace/BrowserPanel.vue': Vue.defineComponent(() => () => null),
  }
  const source = readFileSync(new URL('../src/views/HomeView.vue', import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: 'home-model-catalog', inlineTemplate: true })
  const compiled = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module: ${name}`)
    return modules[name]
  }, module, module.exports)
  const renderer = Vue.createRenderer<any, any>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
    parentNode: () => null, nextSibling: () => null,
  })
  const app = renderer.createApp(module.exports.default)
  const renderErrors: unknown[] = []
  app.config.errorHandler = error => { renderErrors.push(error) }
  app.directive('drag-region', {})
  try {
    app.config.globalProperties.$t = testLocale.t;
    app.mount({})
    await Vue.nextTick()
    assert.deepEqual(renderErrors, [], 'Home must render without swallowed component errors')
    assert.equal(loads, 1)
    assert.deepEqual(inputProps.models.map((model: AvailableModelItem) => model.id), ['active'])
    assert.deepEqual(inputProps.thinkingOptions, [{ value: '深', label: '深' }])
    assert.equal(inputProps.thinkingMode, '深')
  } finally {
    app.unmount()
    resources.availableModelsCache.get = getAvailable
    resources.modelsCache.get = getModels
    resources.availableModelsCache.set(previousAvailable)
    resources.modelsCache.set(previousModels)
    resources.providersCache.set(previousProviders)
  }
})

// ---- Lost-response navigation through the REAL HomeView assembly (same compiler-sfc harness as above) ----
// The user does NOT confirm a resend (SSE updates regardless). What matters is that a lost chat receipt
// never blocks OBSERVATION: the home page must still navigate to the session it already created, so the

// session view opens its first screen (backfill) and event stream. Nothing here ever posts twice.

async function mountHomeWithLostResponse(options: {
  chat: (...args: any[]) => Promise<any>;
  recover: (...args: any[]) => Promise<any>;
  create?: (...args: any[]) => Promise<any>;
  /** Awaited inside every `sessionsCache.get`: lets a test hold the list refresh open. */
  listGate?: () => Promise<void>;
  /** The list never shows the created session (backend indexing lag). */
  listEmpty?: boolean;
}) {
  const Empty = Vue.defineComponent(() => () => null)
  const previousAvailable = resources.availableModelsCache.items.value
  const previousModels = resources.modelsCache.items.value
  const previousProviders = resources.providersCache.items.value
  const getAvailable = resources.availableModelsCache.get
  const getModels = resources.modelsCache.get
  const catalog = [
    { id: 'active', model: 'active-model', thinking_options: [{ value: '深', label: '深' }] },
    { id: 'other', model: 'other-model', thinking_options: [{ value: 'low', label: '低' }, { value: 'high', label: '高' }] },
  ] as AvailableModelItem[]
  resources.availableModelsCache.set([])
  resources.providersCache.set([])
  resources.modelsCache.set([])
  resources.availableModelsCache.get = async () => { resources.availableModelsCache.set(catalog); return catalog }
  resources.modelsCache.get = async () => resources.modelsCache.items.value
  let inputProps: Record<string, any> = {}
  let listRefreshes = 0
  const Input = Vue.defineComponent({
    props: ['models', 'thinkingOptions'],
    setup(props, ctx) { return () => { inputProps = { ...props, ...ctx.attrs }; return null } },
  })
  const errors: string[] = []
  const info: string[] = []
  const store = {
    resetDeviceBindingForHome() {}, loadDevices: async () => {}, restoreLastProjectForHome: async () => {},
    isSessionIndependent: true, standaloneDeviceId: 'local', standaloneDeviceOptions: [{ device_id: 'local', type: 'local' as const }],
    currentWorkspaceBinding: null, currentDeviceId: 'local', currentWorkspace: '',
    workspaceChoiceVersion: 0, workspacePending: false,
    currentSessionId: null as string | null, selectedSession: null as string | null,
    selectSession(id: string) { this.currentSessionId = id; this.selectedSession = id },
    setWorkspaceBinding() {}, markWorkspaceSubmitted() {},
  }
  // Device availability is not what these tests are about: the one selected device is treated as ready.
  const devicesReady = { ...devices, isEngineDeviceUnavailable: () => false, refreshSelectedDeviceStatus() {} }
  // The engine directory state: a stable object that `engineDirectory` holds, always "current", so
  // `ownsDraft()` reduces to the scope/session/revision guards these tests DO care about.
  const engineState = {
    capture: () => 'origin', isCurrent: () => true,
    newSessionSelection: () => ({ connection_id: 'conn' }),
  }
  const modules: Record<string, unknown> = {
    "../../composables/useLocale": testLocale, "../composables/useLocale": testLocale,
    vue: Vue,
    'element-plus/es/components/index.mjs': {
      ElMessage: { error(message: string) { errors.push(String(message)) }, info(message: string) { info.push(String(message)) }, warning(message: string) { info.push(String(message)) } },
    },
    '../services/engineSelection': {
      ensureEngineDirectory: () => engineState, homeEngine: Vue.ref({ id: 'engine', kind: 'local', configuration_sharing_allowed: true, connection_id: 'conn' }),
      homeEngineChoosing: Vue.ref(false),
      deviceHostState: Vue.ref({ state: 'idle' }), legacySshState: Vue.ref({ state: 'idle' }), engineDirectory: Vue.shallowRef(engineState),
      retryDeviceHostConnection: () => {},
      currentEngineNamespaceKey: () => 'engine-fixture',
    },
    '../services/deviceHostSelection': deviceHostSelection,
    '../utils/engineErrorMessage': { engineErrorMessageKey },
    '../stores/app': { useAppStore: () => store },
    '../api': { sessions: { create: options.create ?? (async () => ({ id: 'home-session' })), chat: options.chat, recover: options.recover } },
    '../components/chat/ChatInput.vue': Input,
    '../components/chat/ComposerStatusBar.vue': Empty,
    '../components/chat/DeviceWorkspaceBar.vue': Empty,
    '../components/chat/EnginePicker.vue': Empty,
    '../components/common/AnywhereLogo.vue': Empty,
    '../icons/element': { WarningFilled: Empty },
    '../utils/editorParser': { parseEditorContent: (text: string) => ({ bodyText: text, content: [], command: undefined }) },
    '../utils/persistedSelection': { loadPersistedSelection: () => ({ modelId: 'active', thinking: '深' }), savePersistedSelection() {} },
    '../utils/permissionGroup': permissionGroup,
    '../composables/useModelSelection': { useModelSelection },
    '../composables/sendIntent': { createSendIntents, recoverThrough },
    '../utils/userScope': { userScopeVersion, userScopeOwner: () => 'user-a', onUserScopeChange: () => () => {} },
    '../types/userImages': { storedImagesToRequest },
    '../composables/useSessionStatus': { refreshSessionStatus() {} },
    '../composables/usePendingUserImages': { usePendingUserImages: () => ({ images: Vue.ref([]), hasImages: Vue.computed(() => false), addFiles: async () => ({}), addAnnotation() {}, remove() {}, clear() {}, replace() {}, snapshot: () => [], requestImages: () => [] }) },
    '../utils/browserAnnotations': { annotationFromInput: () => ({}) },
    '../caches/resources': { ...resources, sessionsCache: { get: async () => { listRefreshes++; await options.listGate?.(); return options.listEmpty ? [] : [{ id: 'home-session' }] } } },
    '../caches/devices': devicesReady,
    '../utils/workspaceSelection': workspaceSelection,
    '../utils/workspaceBinding': workspaceBinding,
    '../utils/engineConnections': { engineNamespaceKey },
    '../router': { navigateSettingsTab() {} },
    '../utils/useDraftCache': { captureDraftScope: () => null, migrateDraft: () => '', clearDraft() {} },
    '../utils/composerDraftCache': { loadComposerDraftState: async () => null, saveComposerDraftState: async () => true, clearComposerDraftState() {} },
    '../utils/homeDraftSlot': homeDraftSlotStub,
    '../composables/useWorkbenchPanels': workbenchStub,
    '../composables/useEmbeddedBrowser': { browserTabsForSession: () => [], createBrowserTab: async () => null, closeBrowserTab: async () => {} },
    '../caches/browserSettings': { browserEnabled: Vue.ref(false) },
    '../utils/windowEnv': { isDesktopEnv: false },
    // Same shape as the other .vue stubs in this table: the component itself, not a `{ default }` wrapper
    // (the bundled code reads `.default` after __toESM, which would otherwise wrap it once more).
    '../components/common/SplitPane.vue': Vue.defineComponent({ setup(_p, { slots }) {
      return () => Vue.h('div', { class: 'split-pane' }, { default: () => [slots.home?.(), slots.workspace?.()] })
    } }),
    '../composables/useSessionBus': { provideSessionBus: () => homeBusStub, SESSION_BUS_EVENTS: { browserAnnotationCreated: 'browser-annotation-created', browserAnnotationResult: 'browser-annotation-result' } },
    '../components/workspace/SideDock.vue': Vue.defineComponent(() => () => null),
    '../components/workspace/WorkbenchLauncher.vue': Vue.defineComponent(() => () => null),
    '../components/workspace/WorkspacePanel.vue': Vue.defineComponent(() => () => null),
    '../components/workspace/BrowserPanel.vue': Vue.defineComponent(() => () => null),
  }
  const source = readFileSync(new URL('../src/views/HomeView.vue', import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: 'home-resend-as-new', inlineTemplate: true })
  const compiled = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module: ${name}`)
    return modules[name]
  }, module, module.exports)
  const renderer = Vue.createRenderer<any, any>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
    parentNode: () => null, nextSibling: () => null,
  })
  const app = renderer.createApp(module.exports.default)
  const renderErrors: unknown[] = []
  app.config.errorHandler = error => { renderErrors.push(error) }
  app.directive('drag-region', {})
  app.config.globalProperties.$t = testLocale.t;
  app.mount({})
  await Vue.nextTick()
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await Vue.nextTick() }
  return {
    store, errors, info, flush,
    listRefreshes: () => listRefreshes,
    pickModel: (id: string) => inputProps['onUpdate:modelId'](id),
    send: (text: string) => inputProps.onSend(text),
    /** The composer updates the draft text (v-model:model-text): bumps the home revision synchronously. */
    editDraft: (text: string) => inputProps['onUpdate:modelText'](text),
    cleanup() {
      app.unmount()
      resources.availableModelsCache.get = getAvailable
      resources.modelsCache.get = getModels
      resources.availableModelsCache.set(previousAvailable)
      resources.modelsCache.set(previousModels)
      resources.providersCache.set(previousProviders)
    },
  }
}


test('首页丢回执不阻塞观察：会话已创建就导航到它，首屏补档+SSE 由会话页接管，且零重发', async () => {
  const posts: any[] = []
  const home = await mountHomeWithLostResponse({
    chat: async (...args) => { posts.push(args); throw new Error('reply lost') },
    recover: async () => { throw Object.assign(new Error('undetermined'), { code: 'SUBMISSION_UNDETERMINED' }) },
  })
  try {
    await home.send('hello'); await home.flush()
    assert.equal(posts.length, 1, 'exactly one POST; its response was lost')
    assert.equal(home.errors.length, 1, 'the lost response is reported')
    // The session WAS created (create succeeded before the POST). The home page must navigate to it so
    // the session view opens its first screen + stream; the engine's truth then shows whether the
    // message arrived. Staying on the home page would hide a session that is already running.
    assert.equal(home.store.selectedSession, 'home-session', 'navigate to the already-created session')
    assert.equal(posts.length, 1, 'navigating is not a resend')
  } finally { home.cleanup() }
})

test('首页创建会话失败：未发出的消息不得导航，留在首页可普通重试', async () => {
  const posts: any[] = []
  const home = await mountHomeWithLostResponse({
    create: async () => { throw new Error('create failed') },
    chat: async (...args) => { posts.push(args); return { status: 'delivered' } },
    recover: async () => null,
  })
  try {
    await home.send('hello'); await home.flush()
    assert.equal(posts.length, 0, 'nothing was posted: creation failed first')
    assert.equal(home.store.selectedSession, null, 'no session exists, so no navigation')
    assert.equal(home.errors.length, 1, 'the creation failure is reported')
  } finally { home.cleanup() }
})

test('首页丢回执：列表刷新期间用户切到别的会话，刷新完成后不得再把用户导航走', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const posts: any[] = []
  const home = await mountHomeWithLostResponse({
    chat: async (...args) => { posts.push(args); throw new Error('reply lost') },
    recover: async () => { throw Object.assign(new Error('undetermined'), { code: 'SUBMISSION_UNDETERMINED' }) },
    listGate: () => gate,
  })
  try {
    const sending = home.send('hello')
    await home.flush()
    // The list refresh is now held open. Meanwhile the user opens another session from the sidebar.
    home.store.selectSession('other-session')
    release()
    await sending; await home.flush()
    assert.equal(home.store.selectedSession, 'other-session', 'the users own choice wins; no navigation to home-session')
    assert.equal(posts.length, 1, 'nothing was resent')
  } finally { home.cleanup() }
})

test('首页丢回执：列表刷新期间用户改了草稿，刷新完成后留在首页，新草稿不被导航打断', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const home = await mountHomeWithLostResponse({
    chat: async () => { throw new Error('reply lost') },
    recover: async () => { throw Object.assign(new Error('undetermined'), { code: 'SUBMISSION_UNDETERMINED' }) },
    listGate: () => gate,
  })
  try {
    const sending = home.send('hello')
    await home.flush()
    home.editDraft('hello edited')   // bumps the home revision → ownsDraft() is false
    release()
    await sending; await home.flush()
    assert.equal(home.store.selectedSession, null, 'an edited draft keeps the user on the home page')
  } finally { home.cleanup() }
})

test('首页导航失败只报一次不逃出；之后重试观察到明确拒绝时不再尝试导航，也不重发', async () => {
  const posts: any[] = []
  const home = await mountHomeWithLostResponse({
    chat: async (...args) => { posts.push(args); throw new Error('reply lost') },
    recover: async () => { throw Object.assign(new Error('rejected'), { code: 'SUBMISSION_REJECTED' }) },
    listEmpty: true,   // the list never shows the session: navigation cannot succeed
  })
  try {
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    try {
      await home.send('hello'); await home.flush()   // lost response → reported; navigation attempted → list lacks it → reported ONCE
      assert.equal(posts.length, 1, 'never resent')
      assert.equal(home.store.selectedSession, null, 'navigation failed, so the user stays on the home page')
      assert.equal(home.errors.length, 2, 'exactly two reports: the lost response and the failed navigation')
      await home.send('hello'); await home.flush()   // retry observes → DEFINITE rejection
      assert.equal(posts.length, 1, 'still never resent')
      assert.equal(home.store.selectedSession, null, 'a definite rejection is not navigated (nothing to observe)')
      assert.equal(home.errors.length, 3, 'the rejection is reported once, and no second navigation attempt')
    } finally { process.off('unhandledRejection', onUnhandled) }
    assert.deepEqual(unhandled, [], 'a failed navigation never escapes the catch as an unhandled rejection')
  } finally { home.cleanup() }
})

test('首页成功与丢回执都只做一次共享列表刷新（命中时 1 次 get，未命中补 1 次），不再重复', async () => {
  for (const lost of [false, true]) {
    let gets = 0
    const home = await mountHomeWithLostResponse({
      chat: async () => { if (lost) throw new Error('reply lost'); return { status: 'delivered' } },
      recover: async () => { throw Object.assign(new Error('undetermined'), { code: 'SUBMISSION_UNDETERMINED' }) },
    })
    try {
      await home.send('hello'); await home.flush()
      assert.equal(home.store.selectedSession, 'home-session', (lost ? 'lost receipt still navigates' : 'accepted navigates'))
      assert.equal(home.listRefreshes(), 1, (lost ? 'lost-receipt' : 'accepted') + ' path: exactly one list refresh when the first get already has the session')
    } finally { home.cleanup() }
  }
})

test('首页切换到不兼容的模型后直接发送，首条请求显式携带新模型的第一档', async () => {
  const posts: any[] = []
  const home = await mountHomeWithLostResponse({
    chat: async (...args) => { posts.push(args); return { status: 'delivered' } },
    recover: async () => null,
  })
  try {
    home.pickModel('other')
    await home.send('hello')
    assert.equal(posts.length, 1)
    assert.equal(posts[0][2].model_id, 'other')
    assert.equal(posts[0][2].thinking, 'low')
  } finally { home.cleanup() }
})
