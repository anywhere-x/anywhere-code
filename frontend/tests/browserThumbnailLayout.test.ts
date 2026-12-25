import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as embedded from "../src/composables/useEmbeddedBrowser";

const require = createRequire(import.meta.url);
const { parse } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const ts = require("typescript") as typeof import("typescript");

test("对话缩略图正式退役：生产组件、布局模块及 ChatView 装配均不存在", () => {
  assert.equal(existsSync(new URL("../src/components/chat/BrowserThumbnail.vue", import.meta.url)), false);
  assert.equal(existsSync(new URL("../src/composables/browserThumbnailLayout.ts", import.meta.url)), false);
  assert.equal(existsSync(new URL("../src/composables/browserFrameGate.ts", import.meta.url)), false);
  assert.equal("browserThumbnailTab" in embedded, false);
  const { descriptor } = parse(readFileSync(new URL("../src/views/ChatView.vue", import.meta.url), "utf8"));
  const script = ts.createSourceFile("ChatView.ts", descriptor.scriptSetup!.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = script.statements.filter(ts.isImportDeclaration).map(statement => (statement.moduleSpecifier as import("typescript").StringLiteral).text);
  assert.equal(imports.some(path => /BrowserThumbnail|browserThumbnailLayout/.test(path)), false);
  const tags: string[] = [];
  function visit(node: any) {
    if (node.tag) tags.push(node.tag);
    for (const child of node.children ?? []) visit(child);
  }
  visit(descriptor.template!.ast);
  assert.equal(tags.includes("BrowserThumbnail"), false);
});
