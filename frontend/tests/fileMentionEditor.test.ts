import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as Vue from 'vue';
import * as state from '@codemirror/state';
import * as view from '@codemirror/view';
import * as commands from '@codemirror/commands';
import * as language from '@codemirror/language';
import * as markdown from '@codemirror/lang-markdown';
import * as mention from '../src/components/chat/fileMention';
import * as parser from '../src/utils/editorParser';
import * as links from '../src/utils/markdownLinks';
import * as annotations from '../src/utils/browserAnnotations';
import * as locale from '../src/composables/useLocale';
const require = createRequire(import.meta.url);
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc');
const { transformSync } = require('esbuild') as typeof import('esbuild');
const { descriptor } = parse(readFileSync(new URL('../src/components/chat/ChatEditor.vue', import.meta.url), 'utf8'));
const code = transformSync(compileScript(descriptor, { id: 'mention-editor-test' }).content, { loader: 'ts', format: 'cjs' }).code;

test('keyboard retry restores editor focus before replacing the retry button; panel Escape also restores focus', () => {
  const scope = Vue.effectScope(), calls: string[] = [];
  let current = true;
  const search = {
    visible: Vue.ref(false), mode: Vue.ref('categories'), loading: Vue.ref(false), error: Vue.ref('offline'), retryable: Vue.ref(true), incomplete: Vue.ref(false), hasDirectoryErrors: Vue.ref(false), items: Vue.ref([]), index: Vue.ref(0), query: Vue.ref(''),
    openCategories() { this.query.value = ''; this.mode.value = 'categories'; this.visible.value = true; },
    open(query: string) { calls.push('open-files'); this.mode.value = 'files'; this.query.value = query; this.visible.value = true; },
    close() { calls.push('close'); this.visible.value = false; },
    retry() { calls.push('retry'); this.loading.value = true; this.error.value = ''; },
    isCurrent: () => current, canSelect: () => false,
  };
  const editor = { state: state.EditorState.create(), composing: false, focus() { calls.push('focus'); }, dispatch() {}, destroy() {} };
  const module = { exports: {} as { default: { setup: (props: Record<string, unknown>, context: unknown) => Record<string, any> } } };
  const noOp = () => {};
  const mocks: Record<string, unknown> = {
    vue: { ...Vue, onMounted: noOp, onBeforeUnmount: noOp, watch: noOp },
    '@codemirror/state': state,
    '@codemirror/view': { ...view, EditorView: new Proxy(view.EditorView, { construct(_target, [options]) { editor.state = options.state; return editor; } }) },
    '@codemirror/commands': commands, '@codemirror/language': language, '@codemirror/lang-markdown': markdown,
    '../../utils/editorParser': parser, '../../utils/markdownLinks': links,
    '../../utils/browserAnnotations': annotations,
    '../../utils/fileClipboard': {}, '../../utils/pasteIntake': {},
    'element-plus': { ElMessage: { error: noOp, warning: noOp } },
    'element-plus/es/components/index.mjs': { ElMessage: { error: noOp, warning: noOp } },
    '../../caches/resources': {}, '../../utils/fileIcon': {}, '../../utils/elementDescriptor': {},
    '../../utils/elementPopover': { hideElementPopover: noOp }, '../../utils/referenceDetails': {},
    '../../composables/useSkillReferencePreview': { useSkillReferencePreview: () => ({ visible: Vue.ref(false) }) },
    '../../composables/useFileMentionSearch': { useFileMentionSearch: () => search },
    '../common/ResourcePreviewDialog.vue': {}, './SlashCommandPanel.vue': {}, './FileMentionPanel.vue': {},
    './fileMention': mention, './chatIcons': { commandIcon: () => '', skillIcon: () => '' },
    '../../icons/svg': { iconSvg: () => '' }, './userMessageMarkdown': {}, '../../composables/useLocale': locale,
    '../../styles/syntaxTags.css': {},
  };
  new Function('require', 'module', 'exports', code)((name: string) => {
    if (!(name in mocks)) throw new Error(`Unexpected import ${name}`);
    return mocks[name];
  }, module, module.exports);
  const props = Vue.reactive({ modelValue: '@src', disabled: false, currentWorkspace: '/work', currentDeviceId: 'remote', currentSessionId: 'one', showCommands: false });
  const setup = scope.run(() => module.exports.default.setup(props, { expose: noOp, emit: noOp }))!;
  try {
    setup.hostRef.value = { addEventListener: noOp, closest: () => null, getBoundingClientRect: () => ({ left: 0, width: 400, top: 300, bottom: 350 }) };
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerWidth: 800, innerHeight: 800 } });
    setup.mount();
    editor.state = editor.state.update({ selection: { anchor: 4 } }).state;
    setup.updateFilePanel(editor, true); calls.length = 0;
    assert.equal(typeof setup.retryFileSearch, 'function', 'the editor must own keyboard retry validation and focus');
    setup.retryFileSearch(); assert.deepEqual(calls, ['focus', 'retry']);
    calls.length = 0; setup.dismissFilePanel(); assert.deepEqual(calls, ['close', 'focus']);
    assert.equal(search.visible.value, false);
    setup.updateFilePanel(editor, true); current = false; calls.length = 0;
    setup.retryFileSearch(); assert.deepEqual(calls, ['close'], 'a stale context cannot restart a search');
    current = true; setup.updateFilePanel(editor, true); props.disabled = true; calls.length = 0;
    setup.retryFileSearch(); assert.deepEqual(calls, ['close'], 'disabled editors cannot retry');
    props.disabled = false; setup.updateFilePanel(editor, true);
    editor.state = editor.state.update({ selection: { anchor: 0 } }).state; calls.length = 0;
    setup.retryFileSearch(); assert.deepEqual(calls, ['close'], 'retry must not reopen a range the caret has left');
    editor.state = state.EditorState.create({ doc: '@', selection: { anchor: 1 } });
    setup.updateFilePanel(editor, true); assert.equal(search.mode.value, 'categories');
    calls.length = 0;
    assert.equal(setup.fileNavKeymapBinding(editor, 'Tab'), true, 'Tab selects the category instead of indenting');
    assert.deepEqual(calls, ['focus', 'open-files']); assert.equal(search.mode.value, 'files');
    setup.dismissFilePanel(); setup.updateFilePanel(editor, true);
    assert.equal(search.mode.value, 'categories', 'a fresh trigger returns to the category menu');
    calls.length = 0; current = false; setup.browseMentionFiles();
    assert.deepEqual(calls, ['close'], 'a stale category must not launch a file search');
    current = true; setup.updateFilePanel(editor, true); setup.browseMentionFiles();
    search.error.value = 'offline'; search.retryable.value = true; search.loading.value = false;
    setup.filePanelRef.value = { focusRetry: () => calls.push('focus-retry') };
    calls.length = 0;
    const tab = { key: 'Tab', shiftKey: false, isComposing: false, preventDefault: () => calls.push('prevent'), stopPropagation: () => calls.push('stop') };
    setup.releaseEmptyMenuTab(tab);
    assert.deepEqual(calls, ['prevent', 'focus-retry', 'stop'], 'Tab reaches teleported retry before unrelated page controls');
    assert.equal(search.visible.value, true);
    calls.length = 0; setup.releaseEmptyMenuTab({ ...tab, shiftKey: true });
    assert.deepEqual(calls, ['close', 'stop'], 'Shift-Tab can leave the empty menu normally');
  } finally { scope.stop(); Reflect.deleteProperty(globalThis, 'window'); }
});
