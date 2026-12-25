/**sessions route title cleaning and search unit tests:
  * - update titles all go through cleanSessionTitle (the same entry point as create/fork);
  * - the sessions table no longer defines the dead last_message_preview column, and search matches title only.
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";
import { SESSION_TITLE_MAX_LEN } from "./_sessionHelpers";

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

function insertSession(id: string, title: string | null): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) " +
        "VALUES (?, 'agent', 'local-user', ?, ?, ?)",
    )
    .run(id, title, now, now);
}

function getTitle(id: string): string | null {
  const row = testDb.current
    .prepare("SELECT title FROM sessions WHERE id = ?")
    .get(id) as { title: string | null };
  return row.title;
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/sessions/update title cleaning", () => {
  it("a title containing an @file placeholder is cleaned before persisting", async () => {
        insertSession("s1", "old title");
    const res = await request(makeApp())
      .post("/api/sessions/update")
            .send({ id: "s1", title: "look at @file[a.py:/a.py] this file" });
    expect(res.status).toBe(200);
        expect(getTitle("s1")).toBe("look at this file");
  });

  it("an over-long title is truncated to the maximum length", async () => {
        insertSession("s2", "old title");
        const long = "a".repeat(SESSION_TITLE_MAX_LEN + 10);
    const res = await request(makeApp())
      .post("/api/sessions/update")
      .send({ id: "s2", title: long });
    expect(res.status).toBe(200);
    expect(getTitle("s2")).toBe(long.slice(0, SESSION_TITLE_MAX_LEN));
  });

  it("stores null when cleaning leaves an empty string (the title column is nullable)", async () => {
        insertSession("s3", "old title");
    const res = await request(makeApp())
      .post("/api/sessions/update")
      .send({ id: "s3", title: "@skill[git]" });
    expect(res.status).toBe(200);
    expect(getTitle("s3")).toBeNull();
  });

  it("a null title passes through as null", async () => {
        insertSession("s4", "old title");
    const res = await request(makeApp())
      .post("/api/sessions/update")
      .send({ id: "s4", title: null });
    expect(res.status).toBe(200);
    expect(getTitle("s4")).toBeNull();
  });

  it("an absent title leaves the existing title unchanged", async () => {
        insertSession("s5", "keep unchanged");
    const res = await request(makeApp())
      .post("/api/sessions/update")
      .send({ id: "s5", pinned: true });
    expect(res.status).toBe(200);
        expect(getTitle("s5")).toBe("keep unchanged");
  });
});

describe("GET /api/sessions/ search and dead last_message_preview column removal", () => {
  it("the sessions table no longer defines a last_message_preview column", () => {
    const cols = testDb.current
      .prepare("PRAGMA table_info(sessions)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).not.toContain("last_message_preview");
  });

  it("search matches title only (queries work on a new DB without the dead column)", async () => {
        insertSession("hit", "deploy script");
        insertSession("miss", "something else");
    const res = await request(makeApp()).get("/api/sessions/").query({
            search: "deploy",
    });
    expect(res.status).toBe(200);
    expect(res.body.items.map((s: { id: string }) => s.id)).toEqual(["hit"]);
  });
});
