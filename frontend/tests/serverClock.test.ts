import assert from "node:assert/strict";
import test from "node:test";
import {
  _resetServerClockForTest,
  serverNow,
  syncServerClock,
} from "../src/utils/serverClock";

test("未取样时 serverNow 等于本机时钟", () => {
  _resetServerClockForTest();
  assert.equal(serverNow(1_000_000), 1_000_000);
});

test("用 server_time 纠偏后 serverNow 对齐服务端", () => {
  _resetServerClockForTest();
  const clientAt = 1_000_000;
  const serverAt = 1_120_000;
  assert.equal(syncServerClock(new Date(serverAt).toISOString(), clientAt), true);
  assert.equal(serverNow(clientAt + 5_000), serverAt + 5_000);
});

test("非法 server_time 不改偏移", () => {
  _resetServerClockForTest();
  assert.equal(syncServerClock("not-a-time", 1_000), false);
  assert.equal(serverNow(1_000), 1_000);
  syncServerClock(new Date(10_000).toISOString(), 1_000);
  assert.equal(syncServerClock("not-a-time", 2_000), false);
  assert.equal(serverNow(2_000), 11_000);
});
