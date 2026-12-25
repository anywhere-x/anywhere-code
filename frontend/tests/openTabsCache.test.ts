import assert from "node:assert/strict";
import test from "node:test";
import {
  OPEN_TABS_PREFIX,
  openTabsPayload,
  openTabsSessionKey,
  parseOpenTabs,
  serializeOpenTabs,
} from "../src/utils/openTabsCache.ts";

test("openTabsSessionKey：按会话分桶，不同会话互不覆盖", () => {
  assert.equal(openTabsSessionKey("sess_a"), `${OPEN_TABS_PREFIX}.sess_a`);
  assert.notEqual(openTabsSessionKey("sess_a"), openTabsSessionKey("sess_b"));
  // 与旧版「设备 + 工作区」桶键（冒号分隔）不冲突
  assert.ok(!openTabsSessionKey("sess_a").includes(":"));
});

test("openTabsPayload：空列表视为无存档（返回空串，供上层删除键）", () => {
  assert.equal(openTabsPayload([], null), "");
  assert.equal(openTabsPayload([{ deviceId: "", path: "/a" }], null), "");
  assert.equal(openTabsPayload([{ deviceId: "local", path: "" }], null), "");
});

test("openTabsPayload：有文件时与序列化结果一致，含去重与上限", () => {
  const files = [
    { deviceId: "local", path: "/a.md" },
    { deviceId: "local", path: "/a.md" },
    { deviceId: "local", path: "/b.md" },
  ];
  assert.equal(openTabsPayload(files, { deviceId: "local", path: "/a.md" }), serializeOpenTabs(files, { deviceId: "local", path: "/a.md" }));
  const many = Array.from({ length: 60 }, (_, i) => ({ deviceId: "local", path: `/f${i}.md` }));
  const payload = openTabsPayload(many, { deviceId: "local", path: "/f0.md" });
  assert.equal(payload, serializeOpenTabs(many, { deviceId: "local", path: "/f0.md" }));
  const parsed = parseOpenTabs(payload);
  assert.equal(parsed?.files.length, 40);
});

test("parseOpenTabs：损坏/异常载荷安全回退 null", () => {
  assert.equal(parseOpenTabs(null), null);
  assert.equal(parseOpenTabs(""), null);
  assert.equal(parseOpenTabs("{"), null);
  assert.equal(parseOpenTabs("[]"), null);
  assert.equal(parseOpenTabs('{"files":"x"}'), null);
  const parsed = parseOpenTabs(serializeOpenTabs([{ deviceId: "local", path: "/a.md" }], { deviceId: "local", path: "/a.md" }));
  assert.deepEqual(parsed, {
    files: [{ deviceId: "local", path: "/a.md" }],
    activeLocation: { deviceId: "local", path: "/a.md" },
  });
});

test("parseOpenTabs：逐条过滤缺少 deviceId/path 的行", () => {
  const parsed = parseOpenTabs(
    '{"files":[{"deviceId":"local","path":"/ok.md"},{"deviceId":"","path":"/bad.md"},{"path":"/bad2.md"},7],"activePath":"/ok.md"}',
  );
  assert.deepEqual(parsed, {
    files: [{ deviceId: "local", path: "/ok.md" }],
    activeLocation: null,
  });
});

 test("同路径双设备的激活身份完整落盘和恢复，缺设备的旧激活项不推断", () => {
  const files = [{ deviceId: "local", path: "/same" }, { deviceId: "remote", path: "/same" }];
  assert.deepEqual(parseOpenTabs(serializeOpenTabs(files, files[1])), { files, activeLocation: files[1] });
  assert.equal(parseOpenTabs(JSON.stringify({ files, activePath: "/same" }))?.activeLocation, null);
  assert.equal(parseOpenTabs(JSON.stringify({ files, activeLocation: { path: "/same" } }))?.activeLocation, null);
  assert.equal(parseOpenTabs(serializeOpenTabs(files, { deviceId: "missing", path: "/same" }))?.activeLocation, null);
});
