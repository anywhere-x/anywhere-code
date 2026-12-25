/** Real CodeEditor SFC and CodeMirror state/history; only the DOM EditorView is replaced. */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import * as editorState from "@codemirror/state";
import * as realView from "@codemirror/view";
import * as commands from "@codemirror/commands";
import * as editorLanguage from "@codemirror/language";
import * as highlight from "@lezer/highlight";
import * as editorLanguages from "../src/components/common/editorLanguages";
import * as editorLanguageController from "../src/components/common/editorLanguageController";
import * as moduleRecovery from "../src/utils/moduleRecovery";
import * as locale from "../src/composables/useLocale";

export function createCodeEditorHarness(baseTestUrl: string) {
  const require = createRequire(baseTestUrl);
  const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
  const { transformSync } = require("esbuild") as typeof import("esbuild");
  const views: DomlessEditorView[] = [];
  class DomlessEditorView {
    static theme = realView.EditorView.theme;
    static lineWrapping = realView.EditorView.lineWrapping;
    static updateListener = realView.EditorView.updateListener;
    state: import("@codemirror/state").EditorState;
    destroyed = false;
    setStateCalls = 0;
    scrollEvents = new Map<string, () => void>();
    scrollDOM = {
      scrollTop: 0,
      addEventListener: (event: string, callback: () => void) => { this.scrollEvents.set(event, callback); },
    };
    constructor(options: { state: import("@codemirror/state").EditorState }) {
      this.state = options.state;
      views.push(this);
    }
    dispatch = (...specs: any[]) => {
      const transaction = specs.length === 1 && specs[0].startState ? specs[0] : this.state.update(...specs);
      this.state = transaction.state;
      for (const callback of this.state.facet(realView.EditorView.updateListener)) {
        callback({ state: this.state, docChanged: transaction.docChanged } as import("@codemirror/view").ViewUpdate);
      }
    };
    setState(state: import("@codemirror/state").EditorState) { this.setStateCalls++; this.state = state; }
    destroy() { this.destroyed = true; this.scrollEvents.clear(); }
  }
  const path = new URL("../src/components/common/CodeEditor.vue", baseTestUrl);
  const { descriptor } = parse(readFileSync(path, "utf8"));
  const content = compileScript(descriptor, { id: path.href, inlineTemplate: true }).content;
  const code = transformSync(content, { loader: "ts", format: "cjs" }).code;
  const module = { exports: {} as { default: Vue.Component } };
  // Every runtime dependency is a static import in the entry's esbuild bundle. In particular,
  // lazy parser extensions must share the exact State/Facet constructors used by this SFC.
  const modules: Record<string, unknown> = {
    vue: Vue,
    "@codemirror/state": editorState,
    "@codemirror/view": { ...realView, EditorView: DomlessEditorView },
    "@codemirror/commands": commands,
    "@codemirror/language": editorLanguage,
    "@lezer/highlight": highlight,
    "./editorLanguages": editorLanguages,
    "./editorLanguageController": editorLanguageController,
    "../../utils/moduleRecovery": moduleRecovery,
    "../../composables/useLocale": locale,
  };
  new Function("require", "module", "exports", code)((name: string) => {
    if (name in modules) return modules[name];
    throw new Error(`Unexpected CodeEditor dependency: ${name}`);
  }, module, module.exports);
  return {
    component: module.exports.default,
    views,
    undo: (view: DomlessEditorView) => commands.undo(view as unknown as import("@codemirror/view").EditorView),
    redo: (view: DomlessEditorView) => commands.redo(view as unknown as import("@codemirror/view").EditorView),
  };
}
