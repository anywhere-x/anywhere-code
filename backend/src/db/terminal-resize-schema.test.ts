import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SCHEMA_SQL } from "./schema";
function insert(db: Database.Database, id: string, instance: string | null, sequence?: number | null) {
  db.prepare(`INSERT INTO terminals(id,owner_user_id,device_id,stable_device_id,runtime_instance_id,runtime_terminal_id,root,state,next_resize_seq,created_at,updated_at) VALUES (?,'owner','device-ref',?,?,'runtime-local-handle','/fixture','running',?,'','')`).run(id, instance === null ? null : "stable-device", instance, sequence === undefined ? 0 : sequence);
}
describe("new-profile terminal ownership and resize sequence schema", () => {
  it("starts the allocated sequence at zero and preserves unknown identity as null", () => {
    const db = new Database(":memory:"); db.exec(SCHEMA_SQL);
    try {
      db.prepare("INSERT INTO terminals(id,owner_user_id,device_id,runtime_terminal_id,root,state,created_at,updated_at) VALUES ('legacy-fixture','owner','device-ref','handle','/fixture','running','','')").run();
      expect(db.prepare("SELECT device_id,stable_device_id,runtime_instance_id,next_resize_seq FROM terminals").get()).toEqual({ device_id: "device-ref", stable_device_id: null, runtime_instance_id: null, next_resize_seq: 0 });
    } finally { db.close(); }
  });
  it("rejects negative, fractional, null and beyond-safe-integer sequence values without wrapping", () => {
    const db = new Database(":memory:"); db.exec(SCHEMA_SQL);
    try {
      insert(db, "maximum", "instance-max", Number.MAX_SAFE_INTEGER);
      expect(() => db.prepare("UPDATE terminals SET next_resize_seq=next_resize_seq+1 WHERE id='maximum'").run()).toThrow();
      for (const [index, invalid] of [-1, 0.5, null, Number.MAX_SAFE_INTEGER + 1].entries()) expect(() => insert(db, `invalid-${index}`, `instance-${index}`, invalid)).toThrow();
      expect(db.prepare("SELECT next_resize_seq FROM terminals WHERE id='maximum'").get()).toEqual({ next_resize_seq: Number.MAX_SAFE_INTEGER });
    } finally { db.close(); }
  });
  it("namespaces reused Runtime terminal handles by full device and instance identity", () => {
    const db = new Database(":memory:"); db.exec(SCHEMA_SQL);
    try {
      insert(db, "first", "instance-a"); insert(db, "restart", "instance-b");
      expect(() => insert(db, "duplicate", "instance-a")).toThrow();
      expect(() => db.prepare("UPDATE terminals SET runtime_instance_id=NULL WHERE id='first'").run()).toThrow();
      expect((db.prepare("SELECT COUNT(*) AS n FROM terminals").get() as { n: number }).n).toBe(2);
    } finally { db.close(); }
  });
});
