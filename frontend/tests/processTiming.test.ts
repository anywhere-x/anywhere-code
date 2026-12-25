import assert from "node:assert/strict";
import test from "node:test";
import { compareProcessOrder, formatProcessDuration, processTiming, type ProcessTimingInput } from "../src/components/chat/processTiming";

const startedAt = "2026-11-12T12:00:00.125Z";
const startMs = Date.parse(startedAt);
const running: ProcessTimingInput = { active: true, state: "running", started_at: startedAt };

test("运行耗时用 ISO 起点与服务端毫秒时钟，忽略预存完成时长", () => {
  assert.deepEqual(processTiming({ ...running, duration_ms: 100 }, startMs + 12_345),
    { kind: "running", durationMs: 12_345 });
  assert.deepEqual(processTiming(running, startMs + 13_345), { kind: "running", durationMs: 13_345 });
  assert.deepEqual(processTiming(running, startMs - 1000), { kind: "running", durationMs: 0 });
});

test("所有非 live 状态优先服务端总毫秒数，且不会随现在增长", () => {
  for (const state of ["completed", "failed", "killed", "exited", "unknown", "running"]) {
    const process = { ...running, active: false, state, duration_ms: 1500,
      finished_at: "2026-11-12T12:00:05.125Z" };
    for (const now of [startMs + 60_000, startMs + 600_000]) {
      assert.deepEqual(processTiming(process, now), { kind: "duration", durationMs: 1500 });
      if (state !== "running") {
        assert.deepEqual(processTiming({ ...process, active: true }, now), { kind: "duration", durationMs: 1500 });
      }
    }
  }
  assert.deepEqual(processTiming({ active: false, state: "completed", duration_ms: 0 }, startMs),
    { kind: "duration", durationMs: 0 });
});

test("完成时长回退为明确起止 ISO 时间之差，保留毫秒且不读取现在", () => {
  const process = { ...running, active: false, state: "completed",
    finished_at: "2026-11-12T12:01:02.625Z" };
  assert.deepEqual(processTiming(process, Number.NaN), { kind: "duration", durationMs: 62_500 });
  assert.deepEqual(processTiming({ ...process, duration_ms: -1 }, startMs), { kind: "duration", durationMs: 62_500 });
  assert.deepEqual(processTiming({ ...process, duration_ms: Number.NaN }, startMs), { kind: "duration", durationMs: 62_500 });
});

test("缺失历史、失效时间和反向完成时间不虚构零耗时或结束时间", () => {
  for (const state of ["unknown", "exited", "completed", "failed", "running"]) {
    assert.equal(processTiming({ ...running, active: false, state }, startMs + 60_000), null);
    assert.equal(processTiming({ ...running, active: false, state, duration_ms: null, finished_at: null }, startMs), null);
  }
  for (const started_at of [undefined, null, "", "   ", "invalid"]) {
    assert.equal(processTiming({ ...running, started_at }, startMs), null);
    assert.equal(processTiming({ ...running, active: false, started_at, finished_at: startedAt }, startMs), null);
  }
  for (const finished_at of ["invalid", "2026-11-12T11:59:59.125Z"]) {
    assert.equal(processTiming({ ...running, active: false, finished_at }, startMs), null);
  }
  for (const duration_ms of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(processTiming({ ...running, active: false, duration_ms }, startMs), null);
  }
  assert.equal(processTiming(running, Number.NaN), null);
});

test("进程排序将真实运行项置顶，历史按结束时间倒序，缺少结束时间回退开始时间", () => {
  const item = (active: boolean, state: string, start: string | null, finish: string | null): ProcessTimingInput =>
    ({ active, state, started_at: start, finished_at: finish });
  const liveOld = item(true, "running", "2026-11-12T10:00:00Z", null);
  const liveNew = item(true, "running", "2026-11-12T11:00:00Z", null);
  const endedLatest = item(false, "completed", "2026-11-12T08:00:00Z", "2026-11-12T13:00:00Z");
  const endedEarlier = item(false, "completed", "2026-11-12T12:00:00Z", "2026-11-12T12:30:00Z");
  const inactiveRunning = item(false, "running", "2026-11-12T12:15:00Z", null);
  const missing = item(false, "unknown", "invalid", null);
  assert.deepEqual([missing, endedEarlier, inactiveRunning, liveOld, endedLatest, liveNew].sort(compareProcessOrder),
    [liveNew, liveOld, endedLatest, endedEarlier, inactiveRunning, missing]);
});

test("展示按毫秒转整秒，跨分钟和小时均保留正确单位", () => {
  for (const [milliseconds, display] of [
    [0, "0:00"], [999, "0:00"], [1000, "0:01"], [1500, "0:01"],
    [59_999, "0:59"], [60_000, "1:00"], [3_599_999, "59:59"],
    [3_600_000, "1:00:00"], [90_061_000, "25:01:01"],
  ] as const) assert.equal(formatProcessDuration(milliseconds), display);
  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(formatProcessDuration(invalid), "");
  }
});
