import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SCHEMA_SQL } from "./schema";
import { planLegacyEngineBindings } from "./engine-legacy-dry-run";
describe("offline legacy Engine mapping dry run", () => {
  it("keeps insufficient evidence unresolved, preserves owner and never selects secret material or writes bindings", () => {
    const db = new Database(":memory:"); db.exec(SCHEMA_SQL);
    db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('old','m','alice','','')").run();
    db.prepare("INSERT INTO product_credentials VALUES (1,'prod','DO-NOT-READ-PRIVATE','https://old.test','','')").run();
    const before = db.prepare("SELECT total_changes() AS n").get();
    const empty = planLegacyEngineBindings(db);
    expect(empty.mappings[0]).toMatchObject({ owner_user_id: "alice", state: "legacy_unresolved" });
    const candidate = planLegacyEngineBindings(db, [{ source: "confirmed_builtin_store", profile_confirmed: true, owner_user_id: "alice", connection_id: "local", product_id: "prod", sessions: [{ product_session_id: "old", engine_session_id: "old-engine", main_agent_id: "m" }] }]);
    expect(candidate.mappings[0]).toMatchObject({ state: "evidence_candidate", candidate: { engine_session_id: "old-engine" } });
    expect(JSON.stringify(candidate)).not.toContain("DO-NOT-READ-PRIVATE");
    expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
    expect(db.prepare("SELECT * FROM engine_session_bindings").all()).toEqual([]); db.close();
  });
});
