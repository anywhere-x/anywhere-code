import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StreamParser } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { markdown } from "@codemirror/lang-markdown";

const stream = <T>(parser: StreamParser<T>): Extension => StreamLanguage.define(parser);
const loaders = {
  // The composer already requires Markdown, whose nested HTML parser statically
  // includes JavaScript/CSS. Use that shared web-language group without fake lazy imports.
  javascript: () => Promise.resolve(javascript({ jsx: true })),
  typescript: () => Promise.resolve(javascript({ typescript: true })),
  tsx: () => Promise.resolve(javascript({ jsx: true, typescript: true })),
  css: () => Promise.resolve(css()),
  html: () => Promise.resolve(html()),
  json: () => import("@codemirror/lang-json").then(m => m.json()),
  markdown: () => Promise.resolve(markdown()),
  yaml: () => import("@codemirror/lang-yaml").then(m => m.yaml()),
  xml: () => import("@codemirror/lang-xml").then(m => m.xml()),
  python: () => import("@codemirror/lang-python").then(m => m.python()),
  rust: () => import("@codemirror/lang-rust").then(m => m.rust()),
  go: () => import("@codemirror/lang-go").then(m => m.go()),
  java: () => import("@codemirror/lang-java").then(m => m.java()),
  cpp: () => import("@codemirror/lang-cpp").then(m => m.cpp()),
  php: () => import("@codemirror/lang-php").then(m => m.php()),
  sql: () => import("@codemirror/lang-sql").then(m => m.sql()),
  shell: () => import("@codemirror/legacy-modes/mode/shell").then(m => stream(m.shell)),
  powershell: () => import("@codemirror/legacy-modes/mode/powershell").then(m => stream(m.powerShell)),
  dockerfile: () => import("@codemirror/legacy-modes/mode/dockerfile").then(m => stream(m.dockerFile)),
  properties: () => import("@codemirror/legacy-modes/mode/properties").then(m => stream(m.properties)),
  toml: () => import("@codemirror/legacy-modes/mode/toml").then(m => stream(m.toml)),
  diff: () => import("@codemirror/legacy-modes/mode/diff").then(m => stream(m.diff)),
  ruby: () => import("@codemirror/legacy-modes/mode/ruby").then(m => stream(m.ruby)),
  swift: () => import("@codemirror/legacy-modes/mode/swift").then(m => stream(m.swift)),
  cmake: () => import("@codemirror/legacy-modes/mode/cmake").then(m => stream(m.cmake)),
  lua: () => import("@codemirror/legacy-modes/mode/lua").then(m => stream(m.lua)),
  r: () => import("@codemirror/legacy-modes/mode/r").then(m => stream(m.r)),
  latex: () => import("@codemirror/legacy-modes/mode/stex").then(m => stream(m.stex)),
  vb: () => import("@codemirror/legacy-modes/mode/vb").then(m => stream(m.vb)),
  clojure: () => import("@codemirror/legacy-modes/mode/clojure").then(m => stream(m.clojure)),
  elm: () => import("@codemirror/legacy-modes/mode/elm").then(m => stream(m.elm)),
  erlang: () => import("@codemirror/legacy-modes/mode/erlang").then(m => stream(m.erlang)),
  haskell: () => import("@codemirror/legacy-modes/mode/haskell").then(m => stream(m.haskell)),
  perl: () => import("@codemirror/legacy-modes/mode/perl").then(m => stream(m.perl)),
  scheme: () => import("@codemirror/legacy-modes/mode/scheme").then(m => stream(m.scheme)),
  smalltalk: () => import("@codemirror/legacy-modes/mode/smalltalk").then(m => stream(m.smalltalk)),
  coffee: () => import("@codemirror/legacy-modes/mode/coffeescript").then(m => stream(m.coffeeScript)),
  crystal: () => import("@codemirror/legacy-modes/mode/crystal").then(m => stream(m.crystal)),
  groovy: () => import("@codemirror/legacy-modes/mode/groovy").then(m => stream(m.groovy)),
  csharp: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.csharp)),
  scala: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.scala)),
  kotlin: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.kotlin)),
  dart: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.dart)),
  objectiveC: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.objectiveC)),
  objectiveCpp: () => import("@codemirror/legacy-modes/mode/clike").then(m => stream(m.objectiveCpp)),
} satisfies Record<string, () => Promise<Extension>>;

type Language = keyof typeof loaders;
const aliases: Record<string, Language> = {};
for (const [language, extensions] of Object.entries({
  javascript: "js mjs cjs jsx javascript",
  typescript: "ts typescript",
  tsx: "tsx",
  css: "css scss less sass styl stylus",
  html: "vue svelte html htm xhtml",
  json: "json jsonc json5",
  markdown: "md markdown mdx",
  yaml: "yaml yml",
  xml: "xml svg xaml resx plist rss atom xsd",
  python: "py pyi pyw python",
  shell: "sh bash zsh shell ksh bat cmd makefile mk gnu-makefile",
  powershell: "ps1 psm1 powershell",
  dockerfile: "dockerfile",
  properties: "ini cfg conf config properties editorconfig env",
  toml: "toml",
  diff: "diff patch",
  rust: "rs rust",
  go: "go",
  java: "java",
  cpp: "c h cc cpp cxx hpp hh hxx",
  php: "php php3 php4 php5 phtml",
  sql: "sql",
  kotlin: "kt kts kotlin",
  scala: "scala sbt",
  dart: "dart",
  swift: "swift",
  objectiveC: "m objc",
  objectiveCpp: "mm",
  csharp: "cs csharp",
  vb: "vb vbnet",
  ruby: "rb ruby rake gemspec",
  crystal: "cr crystal",
  lua: "lua",
  r: "r",
  perl: "pl pm perl",
  clojure: "clj cljs cljc clojure",
  scheme: "el lisp scm scheme cl common-lisp",
  erlang: "ex exs elixir erl erlang",
  haskell: "hs lhs haskell",
  elm: "elm",
  groovy: "groovy gradle",
  coffee: "coffee",
  latex: "tex latex sty",
  smalltalk: "st smalltalk",
  cmake: "cmake",
}) as Array<[Language, string]>) {
  for (const extension of extensions.split(" ")) aliases[extension] = language;
}

const pending = new Map<Language, Promise<Extension>>();
/** Keep every existing file-extension alias; unknown text remains editable without a parser.
 * Rejected promises are evicted locally; a browser-cached ESM failure still requires a new document.
 */
export function loadEditorLanguage(extension: string): Promise<Extension> {
  const language = aliases[extension.toLowerCase()];
  if (!language) return Promise.resolve([]);
  let task = pending.get(language);
  if (!task) {
    task = loaders[language]().catch(error => {
      pending.delete(language);
      throw error;
    });
    pending.set(language, task);
  }
  return task;
}
