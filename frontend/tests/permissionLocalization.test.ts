import { test } from "node:test";
import assert from "node:assert/strict";
import { setLocale, t } from "../src/composables/useLocale";
import {
  FALLBACK_PRESETS, injectPresetCatalog, permissionPresetByName,
  permissionPresetDisplay, permissionForGroup,
} from "../src/utils/permissionGroup";

test("系统目录的名称和说明跟随语言，显示投影保留身份、tags与发送配置", () => {
  const source = FALLBACK_PRESETS.map(preset => ({
    name: preset.name, label: `服务端-${preset.name}`, description: "后端中文说明",
    tags: ["catalog-tag"], rules: [{ action: "deny" }],
  }));
  const before = JSON.stringify(source);
  const payload = permissionForGroup("ai_review");
  injectPresetCatalog(source);
  try {
    for (const locale of ["en", "zh-CN", "en"] as const) {
      setLocale(locale);
      for (const preset of FALLBACK_PRESETS) {
        const projected = permissionPresetByName(preset.name)!;
        assert.equal(projected.label, preset.label);
        assert.equal(projected.description, preset.description);
        assert.deepEqual(projected.tags, ["catalog-tag"]);
        const original = source.find(item => item.name === preset.name)!;
        const display = permissionPresetDisplay(original);
        assert.equal(display.name, original.name);
        assert.equal(display.tags, original.tags);
        assert.equal(display.rules, original.rules);
      }
      assert.equal(permissionPresetByName("workspace_default")?.label, t("utils.permissionGroup.preset.workspaceDefault.label"));
      assert.deepEqual(permissionForGroup("ai_review"), payload);
      assert.equal(JSON.stringify(source), before);
    }
  } finally {
    injectPresetCatalog([]);
    setLocale("zh-CN");
  }
});

test("自定义目录文本原样显示，不按文本内容猜测系统权限", () => {
  const custom = { name: "custom-team", label: "默认权限 @{literal}", description: "中文团队说明 {workspace}", tags: ["workspace"] };
  injectPresetCatalog([custom]);
  try {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale);
      assert.equal(permissionPresetDisplay(custom), custom);
      assert.deepEqual(permissionPresetByName(custom.name), custom);
    }
  } finally {
    injectPresetCatalog([]);
    setLocale("zh-CN");
  }
});
