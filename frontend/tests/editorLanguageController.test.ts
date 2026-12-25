import assert from "node:assert/strict";
import test from "node:test";
import { Compartment, EditorState, Facet, type Extension } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { createEditorLanguageController } from "../src/components/common/editorLanguageController";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("late parser loads preserve edits, undo, selection, readonly and independent theme compartments", async () => {
  const parser = new Compartment(), readonly = new Compartment(), theme = new Compartment();
  const themeFacet = Facet.define<string, string>({ combine: values => values[0] ?? "" });
  const syntaxFacet = Facet.define<string, string>({ combine: values => values[0] ?? "plain" });
  let state = EditorState.create({ doc: "initial", extensions: [
    history(), parser.of([]), readonly.of(EditorState.readOnly.of(false)), theme.of(themeFacet.of("light")),
  ] });
  const gate = deferred<Extension>();
  const controller = createEditorLanguageController(() => gate.promise, extension => {
    state = state.update({ effects: parser.reconfigure(extension) }).state;
  });
  const pending = controller.select("python");
  state = state.update({ changes: { from: 7, insert: " edit" }, selection: { anchor: 4, head: 8 } }).state;
  state = state.update({ effects: [readonly.reconfigure(EditorState.readOnly.of(true)), theme.reconfigure(themeFacet.of("dark"))] }).state;
  gate.resolve(syntaxFacet.of("python"));
  await pending;
  assert.equal(state.doc.toString(), "initial edit");
  assert.deepEqual([state.selection.main.anchor, state.selection.main.head], [4, 8]);
  assert.equal(state.readOnly, true);
  assert.equal(state.facet(themeFacet), "dark");
  assert.equal(state.facet(syntaxFacet), "python");
  assert.equal(undoDepth(state), 1);
  assert.equal(undo({ state, dispatch: transaction => { state = transaction.state; } }), false);
  state = state.update({ effects: readonly.reconfigure(EditorState.readOnly.of(false)) }).state;
  assert.equal(undo({ state, dispatch: transaction => { state = transaction.state; } }), true);
  assert.equal(state.doc.toString(), "initial");
});

test("switching languages rejects older success/failure, and dispose blocks all late results", async () => {
  const first = deferred<Extension>(), second = deferred<Extension>(), third = deferred<Extension>();
  const queue = [first, second, third];
  const applied: Extension[] = [];
  const controller = createEditorLanguageController(() => queue.shift()!.promise, value => applied.push(value));
  const a = controller.select("a"), b = controller.select("b");
  second.resolve([EditorState.tabSize.of(2)]); await b;
  const count = applied.length;
  first.reject(new Error("old request")); await a;
  assert.equal(controller.state, "ready", "a stale failure cannot publish reload-required for the new language");
  assert.equal(applied.length, count);
  const c = controller.select("c");
  const beforeDispose = applied.length;
  controller.dispose();
  third.resolve([EditorState.tabSize.of(3)]); await c;
  await controller.select("after-dispose");
  assert.equal(applied.length, beforeDispose);
});

test("syntax load failure publishes explicit reload recovery while plain text stays usable", async () => {
  let calls = 0;
  const states: string[] = [], applied: Extension[] = [];
  const controller = createEditorLanguageController(async (language) => {
    calls++;
    if (language === "sql") throw new Error("offline");
    return [];
  }, extension => applied.push(extension), state => states.push(state));
  await controller.select("sql");
  assert.deepEqual(applied, [[]]);
  assert.deepEqual(states, ["loading", "reload-required"]);
  assert.equal(calls, 1);
  await controller.select("txt");
  assert.equal(controller.state, "ready");
  assert.deepEqual(applied, [[], [], []]);
  assert.equal(calls, 2);
});

test("an editor reconfiguration bug propagates instead of masquerading as a module loading failure", async () => {
  const failure = new Error("invalid extension");
  let applies = 0;
  const controller = createEditorLanguageController(async () => [], () => { if (++applies === 2) throw failure; });
  await assert.rejects(controller.select("python"), error => error === failure);
  assert.notEqual(controller.state, "reload-required");
});
