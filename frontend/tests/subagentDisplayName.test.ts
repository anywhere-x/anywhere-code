import assert from "node:assert/strict";
import test from "node:test";

import { subagentDefinitionDisplay, subagentAvatarIdentity } from "../src/utils/subagentDisplay.ts";
import { defaultAgentAvatar, resolveAgentAvatar } from "../src/utils/agentAvatar.ts";
import { setLocale } from "../src/composables/useLocale.ts";

/** The product catalogue as `subagents-service.ts` builds it: builtin → `builtin/<name>`, local → `product/<name>`. */
const worker = { name: "worker", state_key: "builtin/worker", source: "builtin", label: "Worker" };
const reviewer = { name: "reviewer", state_key: "product/reviewer", source: "local", label: "代码审查员" };
const reviewerPicked = { ...reviewer, avatar: { shape: "star", color: "red" as const } };

const sameAvatar = (a: { shape: string; color: string }, b: { shape: string; color: string }) =>
  a.shape === b.shape && a.color === b.color;

test("有代理名称就显示它：原样、不翻译，含中文、空格、表情符号与符号", () => {
  const catalog = [worker, reviewer];
  for (const own of ["日志侦探", " 日志 侦探 ", "🛠️ 修复-①", "Senior Reviewer (night shift)"]) {
    assert.equal(subagentDefinitionDisplay("worker", catalog, "执行者", { ownName: own }).label, own.trim(), JSON.stringify(own));
    // 中文与英文界面显示同一个名称：代理名称是模型写的文本，不走任何翻译键。
    assert.equal(subagentDefinitionDisplay("product/reviewer", catalog, "代码审查员", { ownName: own }).label, own.trim());
  }
});

test("代理名称不随界面语言变化，而模板显示名照旧跟随", () => {
  const named = () => subagentDefinitionDisplay("worker", [worker], "Worker", { ownName: "日志侦探" }).label;
  const unnamed = () => subagentDefinitionDisplay("worker", [worker], "Worker").label;
  try {
    setLocale("zh-CN");
    assert.equal(named(), "日志侦探");
    assert.equal(unnamed(), "执行者");
    setLocale("en");
    assert.equal(named(), "日志侦探", "模型写的名称不本地化");
    assert.equal(unnamed(), "Worker", "内置定义的显示名仍随语言");
  } finally { setLocale("zh-CN"); }
});

test("没有代理名称时回退到既有的定义解析，结果与接线前逐字段相同", () => {
  const catalog = [worker, reviewer];
  for (const own of [null, undefined, "", "   "]) {
    assert.deepEqual(
      subagentDefinitionDisplay("worker", catalog, "执行者", { ownName: own }),
      subagentDefinitionDisplay("worker", catalog, "执行者", {}),
      `ownName=${JSON.stringify(own)}`,
    );
    assert.deepEqual(
      subagentDefinitionDisplay("product/reviewer", catalog, "旧标签", { ownName: own, preferRecordedLabel: true }),
      subagentDefinitionDisplay("product/reviewer", catalog, "旧标签", { preferRecordedLabel: true }),
    );
    // Unknown definition, retired definition, empty name: all keep their existing fallbacks.
    for (const name of ["missing-definition", "explore", ""]) {
      assert.deepEqual(subagentDefinitionDisplay(name, catalog, "", { ownName: own }), subagentDefinitionDisplay(name, catalog, ""));
    }
  }
  assert.equal(subagentDefinitionDisplay("worker", catalog, "执行者", { ownName: null }).label, "执行者");
  assert.equal(subagentDefinitionDisplay("product/reviewer", catalog).label, "代码审查员");
});

test("引擎回填的模板显示名不算模型起名：名称照显示，但头像保持定义身份", () => {
  // The engine fills an omitted `name` with the template's display name (its label, else its definition name).
  const filled = [
    { template: "worker", own: "Worker", catalog: [worker] },
    { template: "product/reviewer", own: "代码审查员", catalog: [reviewer] },
    { template: "explorer", own: "explorer", catalog: [{ name: "explorer", state_key: "product/explorer", source: "local" }] },
  ];
  for (const { template, own, catalog } of filled) {
    const before = subagentDefinitionDisplay(template, catalog, own);
    const after = subagentDefinitionDisplay(template, catalog, own, { ownName: own });
    assert.equal(after.label, own, `${template}: the fixed name is what the row shows`);
    assert.deepEqual(after.avatar, before.avatar, `${template}: a filled name must not re-key the avatar`);
  }
  // 头像已不可配置：目录项带不带 avatar 都一样，按定义 name 取哈希，不按 label 取。
  assert.deepEqual(subagentDefinitionDisplay("product/reviewer", [reviewerPicked], "代码审查员", { ownName: "代码审查员" }).avatar, defaultAgentAvatar("reviewer"));
  assert.deepEqual(subagentDefinitionDisplay("product/reviewer", [reviewer], "代码审查员").avatar, defaultAgentAvatar("reviewer"));
  // Same decision through the shared helper the inline avatar path uses.
  assert.equal(subagentAvatarIdentity("worker", worker, "Worker", "Worker"), "builtin/worker");
  assert.equal(subagentAvatarIdentity("product/reviewer", reviewer, "代码审查员", "代码审查员"), "product/reviewer");
});

test("模型确实起了名：头像按代理名称取，且不再使用定义的手选头像", () => {
  for (const own of ["日志侦探", "审查员甲", "Night-shift reviewer"]) {
    const display = subagentDefinitionDisplay("worker", [worker], "Worker", { ownName: own });
    assert.equal(display.label, own);
    assert.deepEqual(display.avatar, defaultAgentAvatar(own), `${own}: a chosen name keys its own avatar`);
  }
  // `日志侦探` happens to hash like the definition's default; the path is still the own name. Pick a name that
  // does not collide so the observable change is pinned too (hashes are 6×6, collisions are expected).
  assert.notDeepEqual(
    subagentDefinitionDisplay("worker", [worker], "Worker", { ownName: "审查员甲" }).avatar,
    subagentDefinitionDisplay("worker", [worker], "Worker").avatar,
  );

  // A subagent the model named separately still gets the hash of that name, never the definition's.
  const picked = subagentDefinitionDisplay("product/reviewer", [reviewerPicked], "代码审查员", { ownName: "审查员甲" });
  assert.deepEqual(picked.avatar, defaultAgentAvatar("审查员甲"));
  assert.deepEqual(resolveAgentAvatar("product/reviewer", [reviewerPicked]), defaultAgentAvatar("reviewer"), "a stale avatar on a catalog item is ignored");
  assert.equal(subagentAvatarIdentity("product/reviewer", reviewerPicked, "代码审查员", "审查员甲"), "审查员甲");
});

test("头像判据不依赖目录是否已加载：用引擎同行给出的显示名作模板显示名", () => {
  // Catalogue not loaded yet: the engine's row label stands in for the template's display name.
  assert.equal(subagentAvatarIdentity("product/reviewer", undefined, "代码审查员", "代码审查员"), "product/reviewer");
  assert.equal(subagentAvatarIdentity("product/reviewer", undefined, "代码审查员", "审查员甲"), "审查员甲");
  // Neither catalogue nor label: the definition name is what the engine would have filled.
  assert.equal(subagentAvatarIdentity("explorer", undefined, "", "explorer"), "explorer");
  assert.equal(subagentAvatarIdentity("explorer", undefined, "", "探路者"), "探路者");
  // No own name at all: the existing definition identity, untouched.
  assert.equal(subagentAvatarIdentity("worker", worker, "Worker", null), "builtin/worker");
  assert.equal(subagentAvatarIdentity("worker", undefined, "", undefined), "worker");
});

test("已知限制：模板 label 改名后，改名前未具名派遣的旧行只换头像、显示名称仍正确", () => {
  // Dispatched unnamed while the label was 「探索者」: the engine fixed `agent_name="探索者"`.
  // The definition's label was later edited to 「探路者」; the read surface cannot say the name was filled.
  const renamed = [{ name: "explore", state_key: "product/explore", source: "local", label: "探路者" }];
  const display = subagentDefinitionDisplay("product/explore", renamed, "探路者", { ownName: "探索者" });
  assert.equal(display.label, "探索者", "BL-30: the fixed name is shown, not the new label");
  assert.deepEqual(display.avatar, defaultAgentAvatar("探索者"), "accepted limit: keyed as its own name");
  // A dispatch after the rename carries the new label and keeps the definition identity.
  const after = subagentDefinitionDisplay("product/explore", renamed, "探路者", { ownName: "探路者" });
  assert.equal(after.label, "探路者");
  assert.equal(subagentAvatarIdentity("product/explore", renamed[0], "探路者", "探路者"), "product/explore");
  assert.ok(sameAvatar(after.avatar, subagentDefinitionDisplay("product/explore", renamed, "探路者").avatar));
});
