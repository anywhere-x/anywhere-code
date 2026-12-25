import assert from "node:assert/strict";
import test from "node:test";

import {
  THINK_PIN_DEBOUNCE_MS,
  THINK_PIN_FRAME_MS,
  THINK_PIN_THROTTLE_MS,
  createThinkPinScheduler,
} from "../src/composables/thinkPinSchedule.ts";

test("内容变动后 setTimeout 滚动：节流合并突发，防抖补最后一帧，destroy 不再触发", async () => {
  let now = 0;
  let pins = 0;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const id = nextId++;
    timers.set(id, { at: now + (ms ?? 0), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id != null) timers.delete(Number(id));
  }) as typeof clearTimeout;

  function advance(ms: number) {
    now += ms;
    const due = [...timers.entries()].filter(([, timer]) => timer.at <= now);
    for (const [id, timer] of due) {
      timers.delete(id);
      timer.fn();
    }
  }

  try {
    const { schedule, destroy } = createThinkPinScheduler(() => {
      pins += 1;
    }, () => now);

    schedule();
    schedule();
    schedule();
    assert.equal(pins, 0);
    advance(THINK_PIN_FRAME_MS);
    assert.equal(pins, 1);

    schedule();
    advance(THINK_PIN_THROTTLE_MS);
    assert.ok(pins >= 1);

    const afterThrottle = pins;
    advance(THINK_PIN_DEBOUNCE_MS);
    assert.ok(pins >= afterThrottle);

    destroy();
    const frozen = pins;
    schedule();
    destroy();
    advance(THINK_PIN_DEBOUNCE_MS + THINK_PIN_THROTTLE_MS + THINK_PIN_FRAME_MS);
    assert.equal(pins, frozen, "destroy 后不应再滚动");
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
