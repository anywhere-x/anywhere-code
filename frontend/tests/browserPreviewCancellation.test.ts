import assert from "node:assert/strict";
import test from "node:test";
import { ElMessage } from "element-plus";
import * as embedded from "../src/composables/useEmbeddedBrowser";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import type { BrowserGuestPreviewStartResult } from "../src/types/embeddedBrowser";

// Preview/agent surface APIs remain available independently of the retired conversation overlay.
test("preview API 保留真实取消、错误与精确 lease 清理语义", async t => {
  const previousWindow = globalThis.window;
  const previousError = ElMessage.error;
  const errors: string[] = [];
  ElMessage.error = ((message: string) => { errors.push(message); }) as typeof ElMessage.error;
  const starts: Array<{ sessionId: string; generation: number }> = [];
  const stops: Array<{ sessionId: string; generation: number; leaseId?: string }> = [];
  let start: () => Promise<BrowserGuestPreviewStartResult> = async () => null;
  (globalThis as any).window = { anywhereDesktop: { browser: {
    guestUserScope: async (userId: string | null) => ({ userId, scopeId: "preview-scope" }),
    guestSnapshot: async () => ({ scopeId: "preview-scope", intents: [], states: [], surfaceRequests: [] }),
    onBrowserEvent() {},
    previewStart: async (sessionId: string, generation: number) => { starts.push({ sessionId, generation }); return start(); },
    previewStop: async (sessionId: string, generation: number, leaseId?: string) => { stops.push({ sessionId, generation, leaseId }); },
  } } };
  try {
    const api = embedded.useEmbeddedBrowser();
    adoptUserScope("preview-user");
    await embedded.refreshBrowserSnapshot();
    embedded.browserGuestIntents.set("a", { scopeId: "preview-scope", sessionId: "a", generation: 1, partition: "preview-a", src: "about:blank" });

    await t.test("正常取消 null 穿过真实 call 不触发 ElMessage", async () => {
      assert.equal(await api.previewStart("a"), null);
      assert.deepEqual(errors, []);
    });
    await t.test("IPC 实际错误仍显示，包括 timeout/generation/permission/capture", async () => {
      for (const reason of ["等待 renderer surface stable 超时", "guest session/generation 不匹配", "Permission denied", "capture failed"]) {
        const message = `Error invoking remote method 'anywhere:browser:preview-start': Error: ${reason}`;
        start = async () => { throw new Error(message); };
        assert.equal(await api.previewStart("a"), null);
        assert.equal(errors.at(-1), message);
      }
      assert.equal(errors.length, 4);
      errors.length = 0;
      start = async () => null;
    });
    await t.test("scope 等待中的 start 在 IPC 发出前被 stop 取消", async () => {
      starts.length = 0;
      const pending = api.previewStart("a");
      await api.previewStop("a");
      assert.equal(await pending, null);
      assert.equal(starts.length, 0);
      assert.deepEqual(errors, []);
    });
    await t.test("旧 lease 清理不能取消排队的新启动，IPC 保持精确 generation 与 lease", async () => {
      starts.length = 0; stops.length = 0;
      const pending = api.previewStart("a");
      await api.previewStop("a", { generation: 1, leaseId: "old-lease" });
      await pending;
      assert.deepEqual(starts, [{ sessionId: "a", generation: 1 }]);
      assert.deepEqual(stops, [{ sessionId: "a", generation: 1, leaseId: "old-lease" }]);
      assert.deepEqual(errors, []);
    });
  } finally {
    clearUserScope();
    ElMessage.error = previousError;
    (globalThis as any).window = previousWindow;
  }
});
