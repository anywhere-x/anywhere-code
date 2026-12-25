/**GET /api/sessions main list limit/offset validation tests:
  * only a plain digit string (/^\d+$/) takes part in paging — parseInt silently truncates ("5x"→5, "1.5"→1), and
  * a malformed limit shrinking the page to a partial value means a silent value change. Malformed values follow this file's /stream cursor precedent
  * (hand-typed URLs must not hard-400 and kill the stream):
  * - a malformed limit (5x / 1.5 / abc / negative) counts as "not passed": everything returned with no total;
  * - a malformed offset counts as 0 (the same first page as passing no offset);
  * - legal limit/offset pass through with unchanged paging behavior (LIMIT/OFFSET + total).
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));

import sessionsRouter from "./sessions";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
  return app;
}

// updated_at increments explicitly, pinning the deterministic pinned DESC, updated_at DESC ordering.
function insertSession(id: string, seq: number): void {
  const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) " +
        "VALUES (?, 'agent', 'local-user', ?, ?, ?)",
    )
    .run(id, id, ts, ts);
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  insertSession("s1", 1);
  insertSession("s2", 2);
  insertSession("s3", 3);
});

afterEach(() => {
  testDb.current?.close();
});

describe("GET /api/sessions legal paging passes through unchanged", () => {
  it("limit=1 → the first row plus total; limit=1&offset=1 → the second row", async () => {
    const paged = await request(makeApp()).get("/api/sessions?limit=1");
    expect(paged.status).toBe(200);
    expect(paged.body.items.map((i: { id: string }) => i.id)).toEqual(["s3"]);
    expect(paged.body.total).toBe(3);

    const next = await request(makeApp()).get("/api/sessions?limit=1&offset=1");
    expect(next.body.items.map((i: { id: string }) => i.id)).toEqual(["s2"]);
    expect(next.body.total).toBe(3);
  });

  it("no limit → everything with no total (the main list behavior is unchanged)", async () => {
    const res = await request(makeApp()).get("/api/sessions");
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual(["s3", "s2", "s1"]);
    expect(res.body).not.toHaveProperty("total");
  });

  it("hides registered Side Chat Sessions from active and archived left catalogs without changing direct metadata", async () => {
    testDb.current.prepare(
      "INSERT INTO session_side_chats(side_session_id, owner_user_id, host_session_id, state, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run("s2", "local-user", "s1", "active", new Date().toISOString());
    const active = await request(makeApp()).get("/api/sessions?limit=10");
    expect(active.status).toBe(200);
    expect(active.body.items.map((i: { id: string }) => i.id)).toEqual(["s3", "s1"]);
    expect(active.body.total).toBe(2);

    testDb.current.prepare("UPDATE sessions SET archived=1 WHERE id=?").run("s2");
    const archived = await request(makeApp()).get("/api/sessions?archived=1");
    expect(archived.status).toBe(200);
    expect(archived.body.items.map((i: { id: string }) => i.id)).toEqual([]);
    const metadata = await request(makeApp()).get("/api/sessions/metadata?id=s2");
    expect(metadata.status).toBe(200);
    expect(metadata.body.item.id).toBe("s2");
    expect(metadata.body.item.side_chat_host_id).toBe("s1");
  });
});

describe("GET /api/sessions malformed limit/offset normalization (no more parseInt truncation)", () => {
  it("limit=5x / 1.5 / abc / -3 → counts as not passed: everything returned with no total", async () => {
        // parseInt would silently truncate: "5x"→5 and "1.5"→1 trigger a wrong page shrink; "abc"→NaN and
        // "-3"→-3 happen to fall back to everything. Any non-digit string counts as "not passed".
    for (const bad of ["5x", "1.5", "abc", "-3"]) {
      const res = await request(makeApp()).get(`/api/sessions?limit=${encodeURIComponent(bad)}`);
      expect(res.status, `limit=${bad}`).toBe(200);
      expect(res.body.items.map((i: { id: string }) => i.id), `limit=${bad}`).toEqual([
        "s3",
        "s2",
        "s1",
      ]);
      expect(res.body, `limit=${bad}`).not.toHaveProperty("total");
    }
  });

  it("offset=2x / 1.5 / abc / -3 → 0: still the first page (legal paging is unaffected)", async () => {
        // parseInt would turn "2x"→2 and "1.5"→1 and silently skip pages; a malformed offset is always the first page.
    for (const bad of ["2x", "1.5", "abc", "-3"]) {
      const res = await request(makeApp()).get(
        `/api/sessions?limit=1&offset=${encodeURIComponent(bad)}`,
      );
      expect(res.status, `offset=${bad}`).toBe(200);
      expect(res.body.items.map((i: { id: string }) => i.id), `offset=${bad}`).toEqual(["s3"]);
      expect(res.body.total, `offset=${bad}`).toBe(3);
    }
  });

  it("an over-long digit offset (passes /^[0-9]+$/ but Number gives Infinity/beyond safe integers) → 0 without a 500", async () => {
        // Over 309 digits Number() gives Infinity, and sending that to better-sqlite3 raises
        // "datatype mismatch" 500; a 19-digit string is beyond the safe integer range and out of bounds too. Normalized like
        // malformed values: 0, the first page.
    for (const huge of ["9".repeat(400), "9".repeat(19)]) {
      const res = await request(makeApp()).get(`/api/sessions?limit=1&offset=${huge}`);
            expect(res.status, `offset length ${huge.length}`).toBe(200);
      expect(res.body.items.map((i: { id: string }) => i.id)).toEqual(["s3"]);
      expect(res.body.total).toBe(3);
    }
  });

  it("an out-of-range digit limit (passes /^[0-9]+$/ but Number gives Infinity/beyond safe integers) → not passed, no 500", async () => {
        // A 20-digit string gives 1e19 in Number() (finite but > 2^63-1); with paged=true,
        // binding it straight to better-sqlite3 raises "datatype mismatch" 500; 19~308 digits all slip through
        // (only >309 digits are stopped by isFinite). Normalized like malformed values: not passed, everything.
    for (const huge of ["9".repeat(20), "9".repeat(400)]) {
      const res = await request(makeApp()).get(`/api/sessions?limit=${huge}`);
            expect(res.status, `limit length ${huge.length}`).toBe(200);
            expect(res.body.items.map((i: { id: string }) => i.id), `limit length ${huge.length}`).toEqual([
        "s3",
        "s2",
        "s1",
      ]);
            expect(res.body, `limit length ${huge.length}`).not.toHaveProperty("total");
    }
  });

  it("limit=0 keeps the existing semantics: no paging, everything returned", async () => {
    const res = await request(makeApp()).get("/api/sessions?limit=0");
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(3);
    expect(res.body).not.toHaveProperty("total");
  });
});
