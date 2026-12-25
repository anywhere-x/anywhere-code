import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveFileIconName,
  resolveFileIconUrl,
  TEXT_FALLBACK_ICON,
} from "../src/utils/fileIcon.ts";

test("YAML / YML 使用专属 yaml 图标", () => {
  assert.equal(resolveFileIconName("config.yaml"), "yaml");
  assert.equal(resolveFileIconName("settings.yml"), "yaml");
  assert.equal(resolveFileIconName("APP.YAML"), "yaml");
  assert.equal(resolveFileIconUrl("config.yaml"), "/assets/icons/file-types/yaml.svg");
});

test("无专属图标时一律用横线 text 兜底", () => {
  assert.equal(resolveFileIconName("notes.nfo"), TEXT_FALLBACK_ICON);
  assert.equal(resolveFileIconName("mystery"), TEXT_FALLBACK_ICON);
  assert.equal(resolveFileIconName("data.notarealext"), TEXT_FALLBACK_ICON);
  assert.equal(resolveFileIconUrl("mystery"), "/assets/icons/file-types/text.svg");
});

test("已知语言仍用专属彩色图标", () => {
  assert.equal(resolveFileIconName("main.py"), "python");
  assert.equal(resolveFileIconName("app.ts"), "typescript");
  assert.equal(resolveFileIconName("readme.md"), "readme");
  assert.equal(resolveFileIconName("notes.txt"), "text");
});

test("常见二进制/图片仍用主题专属图标", () => {
  assert.equal(resolveFileIconName("a.zip"), "zip");
  assert.equal(resolveFileIconName("photo.png"), "image");
  assert.equal(resolveFileIconName("doc.pdf"), "pdf");
});

test("目录走 folder 主题", () => {
  assert.equal(resolveFileIconName("untitled-dir", true), "folder");
});
