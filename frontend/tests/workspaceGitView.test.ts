import assert from "node:assert/strict";
import test from "node:test";

import type { WorkspaceGitStatus } from "../src/api/index.ts";
import { workspaceGitBadgeView } from "../src/components/chat/workspaceGitView.ts";

// 输入框上方 git 徽标与 hover 详情（分支/上游/同步/提交/改动/仓库）的展示归约。

function status(overrides: Partial<WorkspaceGitStatus> = {}): WorkspaceGitStatus {
  return {
    device_id: "local",
    path: "/Users/me/work/repo",
    state: "repo",
    repo_root: "/Users/me/work/repo",
    branch: "main",
    commit: "9f2c1ab",
    detached: false,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    changed: 0,
    reason: "",
    ...overrides,
  };
}

test("徽标：主文案是分支名，改动与领先落后直接进徽标", () => {
  const view = workspaceGitBadgeView(status({ changed: 3, ahead: 2, behind: 1 }));

  assert.ok(view);
  assert.equal(view.label, "main");
  assert.equal(view.detached, false);
  assert.equal(view.changed, 3);
  assert.equal(view.ahead, 2);
  assert.equal(view.behind, 1);
});

test("hover 详情：分支/上游/同步/提交/改动/仓库逐项给出", () => {
  const view = workspaceGitBadgeView(status({ changed: 3, ahead: 2, behind: 1 }));

  assert.ok(view);
  assert.equal(view.head, "main");
  assert.equal(view.upstream, "origin/main");
  assert.equal(view.tracking, "领先 2 · 落后 1");
  assert.equal(view.commit, "9f2c1ab");
  assert.equal(view.changesLine, "3 处未提交");
  assert.equal(view.repoRoot, "/Users/me/work/repo");
});

test("与上游齐平：同步行写「一致」，不摆两个 0", () => {
  const view = workspaceGitBadgeView(status({ ahead: 0, behind: 0 }));

  assert.ok(view);
  assert.equal(view.tracking, "与上游一致");
});

test("没设置上游：upstream / tracking 都为空，浮层不显示「同步」行", () => {
  const view = workspaceGitBadgeView(status({ upstream: "", ahead: 0, behind: 0 }));

  assert.ok(view);
  assert.equal(view.upstream, "");
  assert.equal(view.tracking, "");
});

test("游离 HEAD：详情写「游离 HEAD」，徽标给提交短号", () => {
  const view = workspaceGitBadgeView(status({ detached: true, branch: "", commit: "1a2b3c4" }));

  assert.ok(view);
  assert.equal(view.head, "游离 HEAD");
  assert.equal(view.label, "detached @ 1a2b3c4");
  assert.equal(view.detached, true);
  assert.equal(view.commit, "1a2b3c4");
});

test("分支徽标只显示最后一级，详情里保留全名", () => {
  const branch = "feature/anywhere-workspace-git-badge";
  const view = workspaceGitBadgeView(status({ branch }));

  assert.ok(view);
  assert.ok(view.label.length <= 22);
  assert.equal(view.label.includes("feature/"), false);
  assert.match(view.label, /anywhere/);
  assert.equal(view.head, branch);
});

test("改动数没读到（null）不冒充 0：详情说清是没读到", () => {
  const view = workspaceGitBadgeView(status({ changed: null }));

  assert.ok(view);
  assert.equal(view.changed, null);
  assert.match(view.changesLine, /未读到/);
});

test("不是仓库 / 设备读不到 / 还没有事实：都不出徽标", () => {
  assert.equal(workspaceGitBadgeView(null), null);
  assert.equal(
    workspaceGitBadgeView(status({ state: "not_repo", reason: "当前目录不是 git 仓库" })),
    null,
  );
  assert.equal(
    workspaceGitBadgeView(status({ state: "unavailable", reason: "设备上没有可用的 git" })),
    null,
  );
});

test("读屏摘要一行说全：分支、上游、同步和改动，不增加刷新说明", () => {
  const view = workspaceGitBadgeView(status({ changed: 3, ahead: 1, behind: 0 }));

  assert.ok(view);
  assert.equal(view.summary, "Git main，上游 origin/main，领先 1，3 处未提交");
});