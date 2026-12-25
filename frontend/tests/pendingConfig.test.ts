import assert from "node:assert/strict";
import test from "node:test";
import { projectAgent } from "../src/services/timeline/projection";

const active = {
  rev: 5, status: "running", run_id: "current-run", suspended: false,
  config_request_id: "consumed-request",
  model: { id: "old-model", name: "old", provider: "openai-responses", thinking_level: "low" },
  permission: { preset: "workspace_default", name: "原权限", presence: "attended", attitude: "cautious" },
  workspace: { id: "old-space", cwd: "/old", list: [{ id: "old-space", cwd: "/old", device: "local" }] },
  context_usage: { used: 1200, window: 10000, compact_at: 8000, basis: "usage", complete: true },
};
const queued = {
  request_id: "queued-request",
  model: { id: "new-model", name: "new", provider: "anthropic", thinking_level: "high" },
  permission: { preset: "full_access", name: "新权限", presence: "unattended", attitude: "proceed" },
  workspace: { id: "new-space", cwd: "/new", list: [{ id: "new-space", cwd: "/new", device: "remote" }] },
  context: { window: 20000, compact_at: 16000 },
};

test("未读配置预览模型、权限和工作区，用量与窗口仍属于已生效快照", () => {
  const view = projectAgent({ ...active, pending_config: queued } as never)!;
  assert.deepEqual(view.model, queued.model);
  assert.deepEqual(view.permission, queued.permission);
  assert.deepEqual(view.workspace, { id: "new-space", cwd: "/new", spaces: queued.workspace.list });
  assert.deepEqual(view.appliedWorkspace, { id: "old-space", cwd: "/old", spaces: active.workspace.list });
  assert.deepEqual(view.contextUsage, { used: 1200, window: 10000, compactAt: 8000, basis: "usage", complete: true });
  assert.equal(view.configRequestId, "consumed-request");
  assert.equal(view.pendingConfigRequestId, "queued-request");
  assert.equal(view.status, "running");
  assert.equal(view.runId, "current-run");
});

test("撤回不改变当前用量，配置消费后才展示新窗口和对应估算", () => {
  const preview = projectAgent({ ...active, pending_config: queued } as never)!;
  const withdrawn = projectAgent({ ...active, pending_config: null } as never)!;
  assert.equal(withdrawn.model?.id, "old-model");
  assert.equal(withdrawn.permission?.name, "原权限");
  assert.equal(withdrawn.workspace?.id, "old-space");
  assert.equal(withdrawn.pendingConfigRequestId, null);
  assert.deepEqual(withdrawn.contextUsage, preview.contextUsage);
  const consumed = projectAgent({ ...active, ...queued, config_request_id: queued.request_id,
    context_usage: { used: 2400, ...queued.context, basis: "estimate", complete: false }, pending_config: null } as never)!;
  assert.deepEqual(consumed.model, preview.model);
  assert.deepEqual(consumed.permission, preview.permission);
  assert.deepEqual(consumed.workspace, preview.workspace);
  assert.deepEqual(consumed.contextUsage, { used: 2400, window: 20000, compactAt: 16000, basis: "estimate", complete: false });
  assert.equal(consumed.configRequestId, "queued-request");
});

test("空配置预览不混入旧模型，当前上下文统计仍由生效快照决定", () => {
  const view = projectAgent({ ...active, pending_config: {
    request_id: "cleared", model: null, permission: null, workspace: null, context: null,
  } } as never)!;
  assert.equal(view.model, null);
  assert.equal(view.permission, null);
  assert.equal(view.workspace, null);
  assert.deepEqual(view.contextUsage, projectAgent(active as never)?.contextUsage);
  assert.equal(projectAgent(active as never)?.model?.id, "old-model");
  assert.equal(projectAgent(active as never)?.pendingConfigRequestId, null);
});
