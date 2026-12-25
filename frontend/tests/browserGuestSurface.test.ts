import assert from "node:assert/strict";
import test from "node:test";
import { reactive } from "vue";
import {
  createSurfaceStabilityCoordinator,
  plainGuestSurfaceStable,
} from "../src/composables/useEmbeddedBrowser.ts";
import {
  browserGuestPlacements,
  browserGuestRetryTokens,
  browserGuestSurfaceEntries,
  guestHostShouldYield,
  browserGuestViewportRevision,
  markBrowserGuestViewportChange,
  publishBrowserGuestPlacement,
  requestBrowserGuestSurfaceRetry,
} from "../src/composables/browserGuestPlacement.ts";

const sample = (generation: number, requestId: number, width = 900, height = 700) => ({
  generation,
  requestId,
  width,
  height,
  viewportKey: "adaptive",
});

test("prepare 后必须连续两次稳定才 reveal", () => {
  const coordinator = createSurfaceStabilityCoordinator();
  const requestId = coordinator.request(4);
  assert.equal(coordinator.check(sample(4, requestId, 800, 600)), false);
  assert.equal(coordinator.check(sample(4, requestId, 801, 600)), false);
  assert.equal(coordinator.check(sample(4, requestId, 801, 600)), true);
});

test("rAF 冻结时 timer 走同一检查并可揭示", () => {
  const coordinator = createSurfaceStabilityCoordinator();
  const requestId = coordinator.request(2);
  const timerTick = () => coordinator.check(sample(2, requestId));
  assert.equal(timerTick(), false);
  assert.equal(timerTick(), true);
});

test("旧 request 与旧 generation 的稳定结果均被拒绝", () => {
  const coordinator = createSurfaceStabilityCoordinator();
  const oldRequest = coordinator.request(1);
  assert.equal(coordinator.check(sample(1, oldRequest)), false);
  const currentRequest = coordinator.request(2);
  assert.equal(coordinator.check(sample(1, oldRequest)), false);
  assert.equal(coordinator.check(sample(2, oldRequest)), false);
  assert.equal(coordinator.check(sample(2, currentRequest)), false);
  assert.equal(coordinator.check(sample(2, currentRequest)), true);
});

test("viewport 变化会重新开始连续稳定计数", () => {
  const coordinator = createSurfaceStabilityCoordinator();
  const requestId = coordinator.request(8);
  const adaptive = sample(8, requestId);
  assert.equal(coordinator.check(adaptive), false);
  assert.equal(coordinator.check({ ...adaptive, viewportKey: "fixed:1280x800@0.75" }), false);
  assert.equal(coordinator.check({ ...adaptive, viewportKey: "fixed:1280x800@0.75" }), true);
});

test("两个会话 intent 同时拥有唯一稳定 surface，切 current 不换 key", () => {
  const intents = new Map([
    ["session-a", { sessionId: "session-a", generation: 1, partition: "persist:a", src: "about:blank" as const }],
    ["session-b", { sessionId: "session-b", generation: 4, partition: "persist:b", src: "about:blank" as const }],
  ]);
  const before = browserGuestSurfaceEntries(intents);
  assert.deepEqual(before.map((entry) => entry.key), ["session-a", "session-b"]);
  // current session 是面板 placement，不参与 host 节点身份；后台 b 也会被物化。
  const afterCurrentSwitch = browserGuestSurfaceEntries(intents);
  assert.deepEqual(afterCurrentSwitch, before);
});

test("placement 拒绝旧 generation", () => {
  browserGuestPlacements.clear();
  const base = {
    sessionId: "session-a",
    active: true,
    preparing: false,
    rect: { x: 10, y: 20, width: 800, height: 600 },
    clip: { x: 10, y: 20, width: 800, height: 600 },
    viewport: { kind: "adaptive" as const },
  };
  assert.equal(publishBrowserGuestPlacement({ ...base, generation: 2 }, 2), true);
  assert.equal(publishBrowserGuestPlacement({ ...base, generation: 1 }, 2), false);
  assert.equal(browserGuestPlacements.get("session-a")?.generation, 2);
});

test("元素拾取时网页宿主让出层级，平时保持在面板之上", () => {
  const placement = {
    sessionId: "session-a",
    generation: 2,
    active: true,
    preparing: false,
    rect: { x: 0, y: 0, width: 100, height: 100 },
    clip: { x: 0, y: 0, width: 100, height: 100 },
    viewport: { kind: "adaptive" as const },
  };
  assert.equal(guestHostShouldYield([placement]), false);
  assert.equal(guestHostShouldYield([{ ...placement, suspendInput: true }]), true);
  assert.equal(guestHostShouldYield([{ ...placement, suspendInput: true, active: false }]), false);
});

test("用户 viewport revision 独立于展示缩放，按会话记录且全局单调", () => {
  const a = markBrowserGuestViewportChange("revision-a");
  const b = markBrowserGuestViewportChange("revision-b");
  assert.ok(b > a);
  assert.equal(browserGuestViewportRevision("revision-a"), a);
  assert.equal(browserGuestViewportRevision("revision-b"), b);
  assert.equal(browserGuestViewportRevision("unseen"), 0);
});

test("画面超时重试只接受当前 active generation", () => {
  browserGuestRetryTokens.clear();
  assert.equal(requestBrowserGuestSurfaceRetry("session-a", 1), false);
  assert.equal(requestBrowserGuestSurfaceRetry("session-a", 2), true);
  assert.equal(browserGuestRetryTokens.get("session-a"), 1);
  browserGuestPlacements.set("session-a", {
    ...browserGuestPlacements.get("session-a")!,
    active: false,
  });
  assert.equal(requestBrowserGuestSurfaceRetry("session-a", 2), false);
});

test("surface stable 送进 IPC 前是可克隆的普通对象", () => {
  const viewport = reactive({ width: 785, height: 799 });
  const payload = plainGuestSurfaceStable({
    sessionId: "sess",
    generation: 1,
    requestId: 2,
    leaseId: "lease",
    kind: "preview",
    viewport,
  });
  assert.deepEqual(payload.viewport, { width: 785, height: 799 });
  assert.equal(structuredClone(payload).viewport.width, 785);
  assert.deepEqual(plainGuestSurfaceStable({ ...payload, kind: "panel", takeover: true }), {
    ...payload, kind: "panel", takeover: true,
  });
  assert.equal("takeover" in plainGuestSurfaceStable({ ...payload, takeover: false }), false);
  assert.throws(() => structuredClone({ viewport }));
});
