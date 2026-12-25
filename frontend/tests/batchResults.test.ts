import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/api";
import { resolveBatchDeleteOutcome, resolveBatchUpdateOutcome, resolveSessionArchiveUpdate } from "../src/utils/batchResults";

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
