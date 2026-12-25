import assert from "node:assert/strict";
import test from "node:test";

import { filterFileTree, flattenFileTree, type FilterableTreeNode } from "../src/utils/fileTreeFilter.ts";

function dir(name: string, children: FilterableTreeNode[] = []): FilterableTreeNode {
  return { name, path: `/${name}`, type: "directory", children };
}
function file(name: string, path?: string): FilterableTreeNode {
  return { name, path: path || `/${name}`, type: "file" };
}

test("空查询原样返回", () => {
  const nodes = [file("a.ts")];
  assert.equal(filterFileTree(nodes, "  "), nodes);
});

test("按文件名包含匹配，大小写不敏感", () => {
  const nodes = [file("App.vue"), file("readme.md")];
  const hit = filterFileTree(nodes, "APP");
  assert.deepEqual(hit.map((n) => n.name), ["App.vue"]);
});

test("命中文件时保留祖先目录", () => {
  const nodes = [
    dir("src", [file("main.ts", "/src/main.ts"), file("skip.py", "/src/skip.py")]),
  ];
  const hit = filterFileTree(nodes, "main");
  assert.equal(hit.length, 1);
  assert.equal(hit[0].name, "src");
  assert.deepEqual((hit[0].children || []).map((n) => n.name), ["main.ts"]);
});

test("目录名命中时保留该目录（即使子节点未加载）", () => {
  const nodes = [dir("node_modules")];
  const hit = filterFileTree(nodes, "node");
  assert.equal(hit.length, 1);
  assert.equal(hit[0].name, "node_modules");
});

test("搜索时 flatten 展开匹配分支，忽略折叠", () => {
  const tree = filterFileTree(
    [dir("src", [file("a.ts", "/src/a.ts")])],
    "a.ts",
  );
  const rows = flattenFileTree(tree, {}, true);
  assert.deepEqual(rows.map((n) => n.name), ["src", "a.ts"]);
});

test("无搜索时 flatten 尊重 expanded", () => {
  const tree = [dir("src", [file("a.ts", "/src/a.ts")])];
  assert.deepEqual(flattenFileTree(tree, {}, false).map((n) => n.name), ["src"]);
  assert.deepEqual(
    flattenFileTree(tree, { "/src": true }, false).map((n) => n.name),
    ["src", "a.ts"],
  );
});
