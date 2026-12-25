import assert from "node:assert/strict";
import test from "node:test";

import {
  bytesLookBinary,
  fileCategory,
  textLooksBinary,
} from "../src/utils/fileType.ts";
import { parseOpenTabs, serializeOpenTabs } from "../src/utils/openTabsCache.ts";

test("已知二进制扩展名归 binary，不因未超大小而当成可编辑", () => {
  assert.equal(fileCategory("model.gguf", 128), "binary");
  assert.equal(fileCategory("weights.safetensors", 100), "binary");
  assert.equal(fileCategory("libfoo.dylib", 2048), "binary");
  assert.equal(fileCategory("a.pyc", 80), "binary");
  assert.equal(fileCategory(".DS_Store"), "binary");
});

test("文本扩展名仍可编辑", () => {
  assert.equal(fileCategory("main.py", 80), "editable");
  assert.equal(fileCategory("README.md", 80), "markdown");
});

test("字节含 NUL 或过多控制符视为二进制", () => {
  assert.equal(bytesLookBinary(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2])), true);
  assert.equal(bytesLookBinary(new TextEncoder().encode("hello\nworld")), false);
});

test("解码后含 NUL / 大量替换符视为二进制", () => {
  assert.equal(textLooksBinary("abc\0def"), true);
  assert.equal(textLooksBinary("正常的中文文本\n"), false);
  assert.equal(textLooksBinary("\uFFFD".repeat(20) + "xx"), true);
});

test("打开文件缓存只序列化 deviceId+path", () => {
  const raw = serializeOpenTabs(
    [
      { deviceId: "local", path: "/ws/a.py" },
      { deviceId: "local", path: "/ws/a.py" },
      { deviceId: "dev-2", path: "/other/b.md" },
    ],
    { deviceId: "local", path: "/ws/a.py" },
  );
  const parsed = parseOpenTabs(raw);
  assert.ok(parsed);
  assert.equal(parsed.files.length, 2);
  assert.deepEqual(parsed.activeLocation, { deviceId: "local", path: "/ws/a.py" });
  assert.equal(parseOpenTabs("not-json"), null);
  assert.equal(parseOpenTabs(null), null);
});
