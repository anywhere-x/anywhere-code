import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SCHEMA_SQL } from "./schema";
import { decodeSessionCatalogCursor, readSessionCatalogCursorPage, sessionCatalogCursorQuery, type SessionCatalogCursor } from "./session-catalog";

function database() {
  const db = new Database(":memory:"); db.exec(SCHEMA_SQL); return db;
}
function connection(db: Database.Database, id: string) {
  db.prepare(`INSERT INTO engine_connections(connection_id,owner_user_id,name,kind,endpoint,product_id,connection_revision,product_auth_version,product_key_version,engine_api_version,client_sdk_version,endpoint_policy,principal_scope,engine_subject,transport_key_revision,credential_ref,state,created_at,updated_at)
    VALUES (?,'owner','fixture','manual_remote','https://fixture.invalid','p','1','1','1','1','1','verified_https','user','fixture','1',?,'active','','')`).run(id, `credential-${id}`);
}
function populate(db: Database.Database, count: number) {
  const insert = db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,pinned,archived,created_at,updated_at) VALUES (?,'m',?,?,?,'same','same')");
  db.transaction(() => {
    for (let i = 0; i < count; i++) insert.run(`s-${String(i).padStart(6, "0")}`, "owner", i % 2, 0);
    for (let i = 0; i < 10; i++) { insert.run(`foreign-${i}`, "other", 1, 0); insert.run(`archived-${i}`, "owner", 1, 1); }
  })();
}
const where = " WHERE s.owner_user_id=? AND s.archived=?";
const params = ["owner", 0];

describe("session catalog keyset query", () => {
  it("seeks every equal-timestamp boundary with a complete index and linear SQLite row visits", () => {
    const counts: Array<{ size: number; visits: number }> = [];
    for (const size of [5000, 10000, 20000]) {
      const db = database();
      try {
        populate(db, size);
        let visits = 0;
        db.function("catalog_visit", (_id: string) => { visits++; return 1; });
        // Observe WHERE candidates in the exact production read helper, including rows discarded by pagination.
        // A regression to OFFSET re-evaluates the skipped prefix on every page and exceeds the linear bound.
        const statements: string[] = [];
        // Use the outer predicate supplied to the production query, not a projected subquery's WHERE.
        const observeCandidates = (sql: string) => sql.replace(where, `${where} AND catalog_visit(s.id)`);
        const observed = { prepare(sql: string) {
          statements.push(sql);
          return db.prepare(sql.startsWith("SELECT s.id,") ? observeCandidates(sql) : sql);
        } } as Database.Database;
        let cursor: SessionCatalogCursor | undefined;
        const ids: string[] = [];
        do {
          const query = sessionCatalogCursorQuery(where, params, 200, cursor);
          for (const sql of [query.sql, observeCandidates(query.sql)]) {
            const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...query.params) as Array<{ detail: string }>;
            expect(plan.some(item => item.detail.includes("idx_sessions_owner_cursor"))).toBe(true);
            if (cursor) expect(plan.some(item => /\(pinned,updated_at,id\)</.test(item.detail))).toBe(true);
            expect(plan.some(item => /TEMP B-TREE|SCAN s\b/.test(item.detail))).toBe(false);
          }
          const page = readSessionCatalogCursorPage(observed, "owner", where, params, 200, cursor);
          expect(page).not.toHaveProperty("total"); ids.push(...page.items.map(item => item.id));
          cursor = page.next_cursor ? decodeSessionCatalogCursor(page.next_cursor) : undefined;
          expect(page.has_more).toBe(cursor !== undefined);
        } while (cursor);
        expect(ids).toHaveLength(size); expect(new Set(ids).size).toBe(size);
        const expected = db.prepare("SELECT id FROM sessions WHERE owner_user_id='owner' AND archived=0 ORDER BY pinned DESC,updated_at DESC,id DESC").all() as Array<{ id: string }>;
        expect(ids).toEqual(expected.map(item => item.id));
        expect(statements.every(sql => !/COUNT\s*\(|\bOFFSET\b/i.test(sql))).toBe(true);
        expect(visits).toBeGreaterThanOrEqual(size);
        expect(visits).toBeLessThanOrEqual(size * 2);
        counts.push({ size, visits });
      } finally { db.close(); }
    }
    for (let i = 1; i < counts.length; i++) expect(counts[i].visits).toBeLessThanOrEqual(counts[i - 1].visits * 2 + 2);
    console.info("session catalog SQLite candidate visits:", counts);
  });

  it("retains owner/connection/legacy filters across tied rows, pin transitions and one-item pages", () => {
    const db = database();
    try {
      populate(db, 605); connection(db, "a"); connection(db, "b");
      const insert = db.prepare("INSERT INTO engine_session_bindings VALUES (?,'owner',?,'p',?,'m','1')");
      db.transaction(() => { for (let i = 0; i < 605; i++) if (i % 3) { const id = `s-${String(i).padStart(6, "0")}`; insert.run(id, i % 2 ? "a" : "b", id); } })();
      const scoped = where + " AND (b.connection_id=? OR b.product_session_id IS NULL)";
      const scopedParams = [...params, "a"];
      const expected = db.prepare("SELECT s.id FROM sessions s LEFT JOIN engine_session_bindings b ON b.product_session_id=s.id AND b.owner_user_id=s.owner_user_id" + scoped + " ORDER BY s.pinned DESC,s.updated_at DESC,s.id DESC").all(...scopedParams) as Array<{ id: string }>;
      for (const limit of [1, 7, 200]) {
        let cursor: SessionCatalogCursor | undefined;
        const ids: string[] = [];
        do {
          const page = readSessionCatalogCursorPage(db, "owner", scoped, scopedParams, limit, cursor);
          expect(page.items.every(item => item.connection_id === "a" || item.binding_state === "legacy_unresolved")).toBe(true);
          ids.push(...page.items.map(item => item.id));
          cursor = page.next_cursor ? decodeSessionCatalogCursor(page.next_cursor) : undefined;
        } while (cursor);
        expect(ids).toEqual(expected.map(item => item.id)); expect(new Set(ids).size).toBe(ids.length);
      }
      for (const invalid of ["broken", Buffer.from(JSON.stringify([0, "same"])).toString("base64url"), Buffer.from(JSON.stringify([0, "same", ""])).toString("base64url")]) expect(() => decodeSessionCatalogCursor(invalid)).toThrow("INVALID_SESSION_CURSOR");
    } finally { db.close(); }
  });
});
