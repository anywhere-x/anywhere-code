import assert from "node:assert/strict";
import test from "node:test";

import {
  deviceTypeIconLabel,
  resolveDeviceTypeIconKey,
} from "../src/utils/deviceTypeIcon.ts";

test("内置/本机设备走本地图标", () => {
  assert.equal(resolveDeviceTypeIconKey("builtin"), "local");
  assert.equal(resolveDeviceTypeIconKey("local"), "local");
  assert.equal(resolveDeviceTypeIconKey("BUILTIN"), "local");
  assert.equal(deviceTypeIconLabel("builtin"), "本地设备");
});

test("http/cloud 设备走云端图标", () => {
  assert.equal(resolveDeviceTypeIconKey("http"), "cloud");
  assert.equal(resolveDeviceTypeIconKey("cloud"), "cloud");
  assert.equal(deviceTypeIconLabel("http"), "云端设备");
});

test("未知或空类型走兜底图标", () => {
  assert.equal(resolveDeviceTypeIconKey(undefined), "fallback");
  assert.equal(resolveDeviceTypeIconKey(""), "fallback");
  assert.equal(resolveDeviceTypeIconKey("custom"), "fallback");
  assert.equal(deviceTypeIconLabel("custom"), "设备");
});

test("SSH 和 HTTP 远程设备使用同一个云端图标", () => {
  assert.equal(resolveDeviceTypeIconKey("ssh"), "cloud");
  assert.equal(resolveDeviceTypeIconKey("ssh"), resolveDeviceTypeIconKey("http"));
  assert.equal(deviceTypeIconLabel("ssh"), "云端设备");
});
