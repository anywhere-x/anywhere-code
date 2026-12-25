import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDraftMedia } from "../src/draft-media";

test("private image bytes survive a fresh storage instance and remain owner scoped", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "draft-media-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const media = createDraftMedia(root), scope = media.scope(1, "fixture-owner");
  const bytes = Uint8Array.from([137, 80, 78, 71, 0, 255]);
  const saved = media.put(1, scope.scopeId, "image/png", bytes);
  assert.equal(saved.status, "stored");
  if (saved.status !== "stored") throw new Error("expected stored bytes");
  assert.deepEqual(media.get(1, scope.scopeId, saved.value), { status: "stored", value: bytes });
  const restarted = createDraftMedia(root), next = restarted.scope(2, "fixture-owner");
  assert.deepEqual(restarted.get(2, next.scopeId, saved.value), { status: "stored", value: bytes });
  const switched = restarted.scope(2, "fixture-other-owner");
  assert.deepEqual(restarted.get(2, next.scopeId, saved.value), { status: "failed", code: "SCOPE_CHANGED" });
  assert.deepEqual(restarted.get(2, switched.scopeId, saved.value), { status: "failed", code: "INVALID_ARGUMENT" });
  assert.deepEqual(media.get(1, scope.scopeId, saved.value), { status: "failed", code: "NOT_FOUND" });
});

test("write, flush or rename failures return no storage acknowledgement and leave no partial image", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "draft-media-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const operation of ["writeFileSync", "fsyncSync", "renameSync"] as const) {
    const io = { ...fs, [operation]: () => { throw new Error("fixture disk failure"); } };
    const media = createDraftMedia(root, io), scope = media.scope(1, "fixture-owner");
    assert.deepEqual(media.put(1, scope.scopeId, "image/png", Uint8Array.of(1)), { status: "failed", code: "WRITE_FAILED" });
    for (const directory of fs.readdirSync(root)) assert.deepEqual(fs.readdirSync(path.join(root, directory)), []);
  }
});
