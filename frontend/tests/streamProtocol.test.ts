import assert from "node:assert/strict";
import test from "node:test";

import { useSessionSync } from "../src/composables/useSessionSync.ts";
import { localePreference, setLocale } from "../src/composables/useLocale.ts";
import { streamFailure } from "../src/services/timeline/gateway.ts";
import { observationOpening } from "./fixtures/sessionObservation.mjs";

const encoder = new TextEncoder();

function fixture() {
  const fetch = globalThis.fetch;
  const subscriptions: Array<{
    cursor: string;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }> = [];
  let openingReads = 0;
  globalThis.fetch = async (url, init) => {
    const request = JSON.parse(String(init?.body));
    if (String(url).endsWith("/timeline/read")) {
      openingReads += 1;
      return Response.json(observationOpening("s", "main", { agent: { rev: 1 } }));
    }
    assert.ok(String(url).endsWith("/updates/subscribe"));
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        subscriptions.push({ cursor: request.observation_cursor, controller });
      },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  return {
    subscriptions,
    get openingReads() { return openingReads; },
    restore() { globalThis.fetch = fetch; },
    send(index: number, event: string, data: unknown, cursor?: string) {
      const id = cursor === undefined ? "" : `id: ${cursor}\n`;
      subscriptions[index].controller.enqueue(encoder.encode(`${id}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    },
  };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, "observation did not reach the expected state");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test("鉴权拒绝正文中断时仍按 HTTP 状态结案", async () => {
  const fetch = globalThis.fetch;
  for (const [status, code] of [[401, "UNAUTHORIZED"], [403, "FORBIDDEN"]] as const) {
    const failures: unknown[] = [];
    const sync = useSessionSync({ onReadError: error => failures.push(error) });
    let attempts = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/timeline/read")) return Response.json(observationOpening("s", "main"));
      attempts += 1;
      return new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError("error response body interrupted")); },
      }), { status });
    };
    try {
      await sync.open("s", "main");
      await until(() => sync.disconnected.value);
      assert.equal(attempts, 1);
      assert.equal(sync.readError.value?.code, code);
      assert.equal(sync.readError.value?.status, status);
      assert.equal(sync.readError.value?.retryable, false);
      assert.deepEqual(failures, [sync.readError.value]);
    } finally {
      sync.close();
      globalThis.fetch = fetch;
    }
  }
});

test("授权撤销和存储错误停止订阅并显示对应提示，手工恢复重开首屏", async () => {
  const previousLocale = localePreference.value;
  const cases = [
    ["zh-CN", "access_revoked", "访问授权已失效，请检查连接后重新连接"],
    ["en", "access_revoked", "Access authorization is no longer valid. Check the connection and reconnect."],
    ["zh-CN", "storage_corrupted", "会话数据无法读取，同步已停止，重新连接也无法恢复"],
    ["zh-CN", "journal_format_unsupported", "会话数据无法读取，同步已停止，重新连接也无法恢复"],
  ] as const;
  try {
    for (const [language, reason, message] of cases) {
      setLocale(language);
      const events = fixture();
      const sync = useSessionSync();
      try {
        await sync.open("s", "main");
        await until(() => events.subscriptions.length === 1);
        events.send(0, "closed", { reason });
        await until(() => sync.disconnected.value);
        assert.equal(sync.connected.value, false);
        assert.equal(sync.loaded.value, true);
        assert.equal(sync.readError.value?.code, `STREAM_${reason.toUpperCase()}`);
        assert.equal(sync.readError.value?.retryable, false);
        assert.equal(sync.readError.value?.message, message);
        sync.reconnect();
        await until(() => events.subscriptions.length === 2);
        assert.equal(events.openingReads, 2);
        events.send(1, "live_snapshot", { items: [] });
        await until(() => sync.connected.value);
        assert.equal(sync.readError.value, null);
      } finally {
        sync.close();
        events.restore();
      }
    }
  } finally {
    setLocale(previousLocale);
  }
});

test("订阅跨越多个凭证周期，网络断开后从已交付的游标续读", async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const events = fixture();
  const sync = useSessionSync();
  try {
    await sync.open("s", "main");
    await until(() => events.subscriptions.length === 1);
    events.send(0, "live_snapshot", { items: [] });
    for (let index = 0; index < 5; index++) {
      now += 300_001;
      const rev = index + 2;
      const opening = observationOpening("s", "main", { agent: { rev } });
      events.send(0, "update", { snapshot: opening.snapshot }, `cursor-${rev}`);
      await until(() => sync.agent.value?.rev === rev);
      assert.equal(events.subscriptions.length, 1);
      assert.equal(sync.connected.value, true);
    }
    events.subscriptions[0].controller.error(new TypeError("network connection lost"));
    await until(() => events.subscriptions.length === 2);
    assert.equal(events.subscriptions[1].cursor, "cursor-6");
    assert.equal(events.openingReads, 1);
    assert.equal(sync.agent.value?.rev, 6);
    events.send(1, "live_snapshot", { items: [] });
    await until(() => sync.connected.value);
    assert.equal(sync.readError.value, null);
  } finally {
    sync.close();
    events.restore();
  }
});

test("错误类型和显式重试字段决定恢复行为", () => {
  assert.equal(streamFailure({ name: "ProtocolError", message: "retry again later" }).retryable, false);
  assert.equal(streamFailure({ code: "FORBIDDEN", message: "temporary" }).retryable, false);
  assert.equal(streamFailure({ code: "DEVICE_UNAVAILABLE", retryable: true, message: "permanent" }).retryable, true);
});
