import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/api";
import { archiveBlockedDetails, mergeSessionResourceCleanup, partitionArchiveBlocked, resolveBatchDeleteOutcome,
  resolveBatchUpdateOutcome, resolveSessionArchiveUpdate } from "../src/utils/batchResults";

test("批量永久删除只确认deleted，missing和failed保留，拒绝旧best-effort成功", () => {
  assert.deepEqual(resolveBatchDeleteOutcome({ deleted: ["s1"], missing: ["ghost"],
    failed: [{ id: "s2", code: "ARCHIVE_DELETE_DISABLED", message: "禁止删除" }], engine_archive_failed: [],
  }, ["s1", "s2", "ghost"]), { deleted: ["s1"], missing: ["ghost"], failed: [{ id: "s2", code: "ARCHIVE_DELETE_DISABLED", message: "禁止删除" }] });
  for (const invalid of [undefined, {}, { deleted: [], missing: [], failed: [] },
    { deleted: ["s1"], missing: [], failed: [], engine_archive_failed: [{ id: "s1", code: "FAILED" }] },
    { deleted: ["s1"], missing: [], failed: [{ id: "s1", code: "FAILED", message: "failed" }], engine_archive_failed: [] },
    { deleted: ["foreign"], missing: [], failed: [], engine_archive_failed: [] },
  ]) assert.throws(() => resolveBatchDeleteOutcome(invalid, ["s1"]), (error: unknown) => error instanceof ApiError && error.code === "INVALID_RESPONSE");
});

test("批量归档和恢复检查目标状态、完整成功/失败集合，不推定HTTP成功", () => {
  assert.deepEqual(resolveBatchUpdateOutcome({ updated: ["s1"], archived: true, failed: [{ id: "s2", code: "ENGINE_UNAVAILABLE" }] }, ["s1", "s2"], true),
    { updated: ["s1"], archived: true, failed: [{ id: "s2", code: "ENGINE_UNAVAILABLE" }] });
  for (const invalid of [undefined, {}, { updated: ["s1"], archived: true },
    { updated: ["s1"], archived: false, failed: [] }, { updated: ["foreign"], archived: true, failed: [] },
    { updated: ["s1"], archived: true, failed: [{ id: "s1", code: "FAILED" }] },
    { updated: ["s1"], archived: true, failed: [{ id: "s2", code: "FAILED", message: 7 }] },
    { updated: [], archived: true, failed: [] },
    { updated: ["s1"], archived: true, failed: [], engine_archive_failed: [{ id: "s1", code: "FAILED" }] },
  ]) assert.throws(() => resolveBatchUpdateOutcome(invalid, ["s1"], true), /无法确认操作结果/);
});

test("单条归档/恢复必须确认原ID、目标状态、产品更新与引擎成功", () => {
  for (const archived of [false, true]) {
    const valid = { id: "s", updated: true, archived, engine_archived: true };
    assert.deepEqual(resolveSessionArchiveUpdate(valid, "s", archived), valid);
    for (const invalid of [{}, { ...valid, id: "other" }, { ...valid, updated: false }, { ...valid, archived: !archived },
      { ...valid, engine_archived: false }, { id: "s", archived, updated: true }]) {
      assert.throws(() => resolveSessionArchiveUpdate(invalid, "s", archived), /无法确认操作结果/);
    }
  }
});

test("归档被挡时只接受引擎原样的结构化阻塞项，其它错误不读成运行中", () => {
  const details = { activity: "running", pending_block_count: 1, queued_input_count: 2 };
  const outcome = resolveBatchUpdateOutcome({ updated: [], archived: true, failed: [{ id: "s1", code: "ARCHIVE_BLOCKED", details }] }, ["s1"], true);
  assert.deepEqual(outcome.failed, [{ id: "s1", code: "ARCHIVE_BLOCKED", details }]);
  for (const invalid of [
    { updated: [], archived: true, failed: [{ id: "s1", code: "ARCHIVE_BLOCKED", details: { activity: "sleeping", pending_block_count: 0, queued_input_count: 0 } }] },
    { updated: [], archived: true, failed: [{ id: "s1", code: "ARCHIVE_BLOCKED", details: { activity: "running", pending_block_count: -1, queued_input_count: 0 } }] },
    { updated: [], archived: true, failed: [{ id: "s1", code: "ARCHIVE_BLOCKED" }] },
    { updated: [], archived: true, failed: [{ id: "s1", code: "ENGINE_UNAVAILABLE", details }] },
  ]) assert.throws(() => resolveBatchUpdateOutcome(invalid, ["s1"], true), /无法确认操作结果/);
  // A single-session archive refusal carries the same blockers; the product forwards them on the
  // error, and a malformed or missing shape is never read as a statement that the session is running.
  for (const invalid of [undefined, { activity: "sleeping", pending_block_count: 0, queued_input_count: 0 },
    { activity: "running", pending_block_count: 0.5, queued_input_count: 0 }, { activity: "running", pending_block_count: 0 }]) {
    assert.equal(archiveBlockedDetails({ code: "ARCHIVE_BLOCKED", details: invalid }), undefined);
  }
  assert.deepEqual(archiveBlockedDetails({ code: "ARCHIVE_BLOCKED", details }), details);
  assert.equal(archiveBlockedDetails({ code: "DEVICE_UNAVAILABLE", details }), undefined);
});

test("归档拒绝拆成可带确认重试的运行中会话与其它失败", () => {
  const failed = [
    { id: "run", code: "ARCHIVE_BLOCKED", details: { activity: "running" as const, pending_block_count: 0, queued_input_count: 0 } },
    { id: "wait", code: "ARCHIVE_BLOCKED", details: { activity: "idle" as const, pending_block_count: 1, queued_input_count: 0 } },
    { id: "off", code: "ENGINE_UNAVAILABLE" },
  ];
  assert.deepEqual(partitionArchiveBlocked(failed), { blocked: ["run", "wait"], running: ["run"], others: [{ id: "off", code: "ENGINE_UNAVAILABLE" }] });
});

test("多次归档请求的资源清理回执合成一份，每个会话和侧聊只出现一次", () => {
  assert.equal(mergeSessionResourceCleanup([]), undefined);
  assert.equal(mergeSessionResourceCleanup([undefined]), undefined);
  assert.deepEqual(mergeSessionResourceCleanup([{ closed_session_ids: ["a", "b"], deleted_side_chat_ids: ["s1"] }, undefined,
    { closed_session_ids: ["b", "c"], deleted_side_chat_ids: [] }]),
    { closed_session_ids: ["a", "b", "c"], deleted_side_chat_ids: ["s1"] });
});
