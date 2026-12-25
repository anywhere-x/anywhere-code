import assert from "node:assert/strict";
import test from "node:test";
import { ref } from "vue";
import { useFileTree, type TreeNode } from "../src/composables/useFileTree.ts";
import { files } from "../src/api/index.ts";
import { adoptUserScope } from "../src/utils/userScope.ts";

// 目录接口内联的 git 注释：list/batch-list 的 `git` 字段直接落到树节点上，
// 生产方声明什么就显示什么；目录折叠与静默刷新共用同一条链路。

function setup(t: test.TestContext, gitOf?: (path: string) => object | undefined) {
  const device = ref("local"), root = ref("/work/repo"), selected = ref<TreeNode | null>(null);
  t.mock.method(files, "list", async (_device: string, path: string, withGit?: boolean) => {
    assert.equal(withGit, true, "the tree opts into git annotations");
    return {
      path,
      entries: [
        { name: "modified.txt", type: "file" as const, size: 1 },
        { name: "untracked.txt", type: "file" as const, size: 1 },
        { name: "clean.txt", type: "file" as const, size: 1 },
        { name: "sub", type: "directory" as const, size: 0 },
      ],
      ...(gitOf?.(path) ? { git: gitOf(path) } : {}),
    };
  });
  const tree = useFileTree({ deviceId: () => device.value, panelWorkspace: root, selectedNode: selected, gitAnnotations: () => true });
  t.after(() => tree.dispose());
  return { tree, device, root, selected };
}

const REPO_GIT = {
  state: "repo" as const,
  repo_root: "/work/repo",
  entries: [
    { name: "modified.txt", modified: true, untracked: false },
    { name: "untracked.txt", modified: false, untracked: true },
    { name: "sub", modified: true, untracked: true },
  ],
};

test("list 的 git 注释落到节点：文件按名、目录折叠、干净项无标记", async t => {
  adoptUserScope("git-annotations");
  const { tree } = setup(t, () => REPO_GIT);
  await tree.refresh();
  const byName = new Map(tree.treeNodes.value.map(node => [node.name, node]));
  assert.equal(byName.get("modified.txt")?.gitModified, true);
  assert.equal(byName.get("modified.txt")?.gitUntracked, undefined);
  assert.equal(byName.get("untracked.txt")?.gitUntracked, true);
  assert.equal(byName.get("untracked.txt")?.gitModified, undefined);
  assert.equal(byName.get("sub")?.gitModified, true);
  assert.equal(byName.get("sub")?.gitUntracked, true);
  assert.equal(byName.get("clean.txt")?.gitModified, undefined);
  assert.equal(byName.get("clean.txt")?.gitUntracked, undefined);
});

test("静默刷新用 batch-list 的 git 注释重建同样的标记", async t => {
  adoptUserScope("git-annotations-2");
  const { tree } = setup(t, () => REPO_GIT);
  t.mock.method(files, "batchList", async (_device: string, paths: string[], withGit?: boolean) => {
    assert.equal(withGit, true);
    return { results: paths.map(path => ({
      path,
      entries: [
        { name: "modified.txt", type: "file" as const, size: 1 },
        { name: "untracked.txt", type: "file" as const, size: 1 },
      ],
      git: { state: "repo" as const, repo_root: "/work/repo", entries: [
        { name: "modified.txt", modified: true, untracked: false },
        { name: "untracked.txt", modified: false, untracked: true },
      ] },
    })) };
  });
  await tree.refresh();
  await tree.silentRefreshTree();
  const byName = new Map(tree.treeNodes.value.map(node => [node.name, node]));
  assert.equal(byName.get("modified.txt")?.gitModified, true);
  assert.equal(byName.get("untracked.txt")?.gitUntracked, true);
});

test("git 对象缺失时节点保持无标记（不推断）", async t => {
  adoptUserScope("git-annotations-3");
  const { tree } = setup(t, () => undefined);
  await tree.refresh();
  for (const node of tree.treeNodes.value) {
    assert.equal(node.gitModified, undefined);
    assert.equal(node.gitUntracked, undefined);
  }
});
