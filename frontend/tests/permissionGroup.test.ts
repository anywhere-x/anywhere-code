import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_PRESETS,
  injectPresetCatalog,
  isKnownPermissionGroupId,
  normalizePermissionGroupId,
  orderPermissionPresets,
  permissionPresetByName,
  permissionForGroup,
  permissionSelectionId,
  PERMISSION_GROUP_IDS,
  toCatalogItem,
} from "../src/utils/permissionGroup";


test("当前档位只做空值与空白归一，旧协议别名不在运行期接受", () => {
  assert.equal(normalizePermissionGroupId(" full_access "), "full_access");
  assert.equal(normalizePermissionGroupId(""), "workspace_default");
  for (const alias of ["ask", "bypass", "deny", "read_only", "readonly_ask", "review_readonly", "dont_ask", "allow", "default"]) {
    assert.equal(normalizePermissionGroupId(alias), alias);
    assert.equal(isKnownPermissionGroupId(alias), false);
  }
});

test("isKnownPermissionGroupId：闭集判据（幽灵检测）", () => {
  assert.equal(isKnownPermissionGroupId("workspace_default"), true);
  assert.equal(isKnownPermissionGroupId("full_access"), true);
  assert.equal(isKnownPermissionGroupId("custom_gone"), false); // 已删自定义组 → 幽灵
  assert.equal(isKnownPermissionGroupId(""), true); // 空串归一到默认（非幽灵态）
});

test("会话级档位在闭集内可发送（闭集漏收会致新档可选不可发）", () => {
  for (const id of ["readonly", "readonly_deny", "full_ask", "workspace_auto", "full_auto", "full_access_auto"]) {
    assert.equal(isKnownPermissionGroupId(id), true);
    assert.equal(normalizePermissionGroupId(id), id);
  }
  assert.equal(permissionPresetByName("workspace_auto")?.label, "工作区·无人值守");
  assert.equal(permissionPresetByName("full_access_auto")?.label, "完全访问·无人值守");
});

test("产品只可选默认权限、AI审批、完全访问；旧preset只作兼容回显", () => {
  const ordered = orderPermissionPresets(FALLBACK_PRESETS);
  assert.deepEqual(ordered.primary.map(preset => preset.name), ["workspace_default", "ai_review", "full_access"]);
  assert.deepEqual(ordered.more, []);
  assert.equal(ordered.primary[0].label, "默认权限");
  assert.equal(ordered.primary[1].label, "AI审批");
  assert.ok(!PERMISSION_GROUP_IDS.includes("ai_review"), "product identity must not become an engine preset");
  assert.deepEqual(permissionForGroup("readonly_deny"), { preset: "readonly_deny" });
});

test("AI审批只覆盖默认preset的AI字段，旧摘要需重选且不改写其他preset", () => {
  const permission = permissionForGroup("ai_review");
  assert.deepEqual(permission, {
    preset: "workspace_default", name: "ai_review", attitude: "ai_review",
    description: permission.description,
  });
  for (const instruction of ["Workspace default permissions remain in effect", "first request approval", "sandbox_escape_reason", "no user click is needed", "approval is not guaranteed", "does not grant sudo"]) {
    assert.ok(permission.description?.includes(instruction), instruction);
  }
  assert.ok(!permission.description?.includes("thinking tier"));
  assert.deepEqual(permissionPresetByName("ai_review")?.tags, ["workspace", "can_ask_user", "sandboxed"]);
  assert.equal(permissionPresetByName("ai_review")!.description, "通过 AI 自动帮你完成审批");
  assert.equal(isKnownPermissionGroupId("ai_review"), true);
  assert.equal(permissionSelectionId(permission), "ai_review");
  assert.equal(permissionSelectionId({ name: "ai_review", attitude: "ai_review" }), "");
  assert.equal(permissionSelectionId({ preset: "workspace_default" }), "workspace_default");
  assert.equal(permissionSelectionId({ preset: "workspace_default", name: "ai_review", attitude: "cautious" }), "workspace_default");
  assert.equal(permissionSelectionId({ preset: "workspace_default", attitude: "ai_review" }), "workspace_default");
  assert.equal(permissionSelectionId({ name: "workspace_default" }), "");
  for (const preset of PERMISSION_GROUP_IDS.filter(id => id !== "workspace_default")) {
    assert.deepEqual(permissionForGroup(preset), { preset });
    assert.equal(permissionSelectionId({ preset, name: "ai_review", attitude: "ai_review" }), preset);
  }
  assert.equal(permissionSelectionId({ preset: "readonly", name: "workspace_default" }), "readonly");
  assert.equal(permissionSelectionId({ name: "ai_review", attitude: "cautious" }), "");
});

test("toCatalogItem：目录项归一单源——字段拷贝、tags 独立可变形", () => {
  const source = { name: "n1", label: "L1", description: "D1", tags: ["a", "b"] };
  const item = toCatalogItem(source);
  assert.deepEqual(item, { name: "n1", label: "L1", description: "D1", tags: ["a", "b"] });
  // tags 是独立数组：消费方变形不牵连来源对象
  item.tags.push("c");
  item.tags.sort().reverse();
  assert.deepEqual(source.tags, ["a", "b"]);
  // 异常形态（tags 缺失/非数组）回落空数组，不抛错
  assert.deepEqual(toCatalogItem({ name: "x", label: "y", description: "z" }).tags, []);
  assert.deepEqual(
    toCatalogItem({ name: "x", label: "y", description: "z", tags: "bad" as unknown as string[] }).tags,
    [],
  );
});

test("injectPresetCatalog：注入即归一，目录缓存与来源对象解耦", () => {
  try {
    const source = [{ name: "s1", label: "S1", description: "", tags: ["t1"] }];
    injectPresetCatalog(source);
    source[0].tags.push("mutated");
    source[0].label = "changed";
    const cached = permissionPresetByName("s1")!;
    assert.equal(permissionPresetByName("absent"), undefined);
    assert.deepEqual(cached.tags, ["t1"]);
    assert.equal(cached.label, "S1");
    // 注入后的缓存项自身可变形，不影响缓存外的对象
    cached.tags.push("t2");
    assert.deepEqual(source[0].tags, ["t1", "mutated"]);
  } finally {
    injectPresetCatalog([]);
  }
});
