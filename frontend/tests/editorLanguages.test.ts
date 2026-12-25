import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { loadEditorLanguage } from "../src/components/common/editorLanguages";

// Compatibility set from the file editor's existing supported extension contract.
const supported = `js mjs cjs jsx javascript ts tsx typescript vue svelte css scss less sass styl stylus
html htm xhtml json jsonc json5 md markdown mdx yaml yml xml svg xaml resx plist rss atom xsd toml
ini cfg conf config properties editorconfig py pyi pyw python sh bash zsh shell ksh ps1 psm1 powershell
bat cmd dockerfile cmake diff patch makefile mk gnu-makefile rs rust go java kt kts kotlin scala sbt
dart swift c h cc cpp cxx hpp hh hxx m objc mm cs csharp vb vbnet php php3 php4 php5 phtml rb ruby
rake gemspec cr crystal lua r pl pm perl clj cljs cljc clojure el lisp scm scheme cl common-lisp ex exs
elixir erl erlang hs lhs haskell elm groovy gradle coffee tex latex sty st smalltalk sql env`.split(/\s+/);

test("all previously supported file extensions still load real CodeMirror language support", async () => {
  for (const extension of supported) {
    const language = await loadEditorLanguage(extension);
    const state = EditorState.create({ doc: "value = 1", extensions: [language] });
    assert.notEqual(syntaxTree(state).type.name, "", extension);
  }
  for (const extension of ["", "txt", "log", "unknown"]) {
    assert.deepEqual(await loadEditorLanguage(extension), [], extension);
  }
});

test("language aliases share successful loads and TSX retains its JSX grammar", async () => {
  assert.equal(await loadEditorLanguage("PY"), await loadEditorLanguage("python"));
  const state = EditorState.create({ doc: "const node: JSX.Element = <div/>;", extensions: [await loadEditorLanguage("tsx")] });
  const tree = syntaxTree(state).toString();
  assert.ok(tree.includes("JSXElement"), tree);
  assert.ok(!tree.includes("⚠"), tree);
});
