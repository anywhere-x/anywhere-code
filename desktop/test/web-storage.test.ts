import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { assertWindowsPrivate } from "./windows-permission-fixture";
import { createWebStorage, initializeWebStorage, setupWebStorageIpc } from "../src/web-storage";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-storage-"));
  const owners: ReturnType<typeof createWebStorage>[] = [];
  t.after(() => {
    for (const storage of owners) storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const currentDir = path.join(root, "anywhere");
  const file = initializeWebStorage(currentDir);
  const legacy = path.join(currentDir, "web-storage.json");
  const open = (io?: Parameters<typeof createWebStorage>[1]) => {
    const storage = createWebStorage(file, io);
    owners.push(storage);
    return storage;
  };
  return { root, currentDir, file, legacy, open };
}

test("fresh storage is private and never imports sibling profiles or old namespaces", t => {
  const f = fixture(t), other = path.join(f.root, "other-account");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "web-storage.json"), '{"token":"other-user-fixture"}');
  fs.writeFileSync(path.join(f.currentDir, "old-web-storage.json"), '{"token":"old-namespace"}');
  assert.equal(f.open().get("token"), null);
  if (process.platform === "win32") assertWindowsPrivate([f.currentDir, f.file]);
  else {
    assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(f.currentDir).mode & 0o777, 0o700);
  }
  assert.equal(fs.existsSync(f.legacy), false);
  assert.equal(fs.readFileSync(path.join(other, "web-storage.json"), "utf8"), '{"token":"other-user-fixture"}');
});

test("canonical JSON imports once, preserving its bytes and explicit subsequent clears", t => {
  const f = fixture(t), seed = '{"anywhere.theme":"dark","draft":"private","__proto__":"safe"}';
  fs.writeFileSync(f.legacy, seed);
  let reads = 0;
  const storage = f.open({ readFileSync: (...args: Parameters<typeof fs.readFileSync>) => { reads++; return fs.readFileSync(...args); } } as Parameters<typeof createWebStorage>[1]);
  assert.equal(storage.get("anywhere.theme"), "dark");
  assert.equal(storage.get("__proto__"), "safe");
  assert.deepEqual(storage.remove("draft"), { status: "persisted" });
  fs.writeFileSync(f.legacy, "{broken-and-must-never-be-read-again");
  const restarted = f.open({ readFileSync: () => { throw new Error("legacy reread"); } });
  assert.equal(restarted.get("draft"), null);
  assert.equal(restarted.get("anywhere.theme"), "dark");
  assert.equal(reads, 1);
  // The importer itself did not rewrite/delete the source.
  const g = fixture(t); fs.writeFileSync(g.legacy, seed); g.open();
  assert.equal(fs.readFileSync(g.legacy, "utf8"), seed);
});

test("intentionally empty legacy files and objects stay empty", t => {
  for (const raw of ["", "{}"]) {
    const f = fixture(t); fs.writeFileSync(f.legacy, raw);
    assert.equal(f.open().get("draft"), null);
    assert.equal(fs.readFileSync(f.legacy, "utf8"), raw);
  }
});

test("failed or interrupted imports roll back values and marker, then retry without overwriting newer SQLite values", t => {
  const f = fixture(t);
  fs.writeFileSync(f.legacy, '{"first":"partial","bad":123}');
  assert.throws(() => f.open(), /Invalid legacy/);
  const db = new DatabaseSync(f.file);
  assert.equal(db.prepare("SELECT count(*) AS n FROM kv").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM metadata").get()?.n, 0);
  db.prepare("INSERT INTO kv VALUES (?,?)").run("first", "newer");
  db.close();
  fs.writeFileSync(f.legacy, '{"first":"old","draft":"recovered"}');
  assert.throws(() => f.open({ readFileSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } }), /denied/);
  const storage = f.open();
  assert.equal(storage.get("first"), "newer");
  assert.equal(storage.get("draft"), "recovered");
});

test("malformed JSON and corrupt or readonly databases report errors rather than silently clearing drafts", t => {
  const f = fixture(t); fs.writeFileSync(f.legacy, "{broken");
  assert.throws(() => f.open(), SyntaxError);
  assert.equal(fs.readFileSync(f.legacy, "utf8"), "{broken");
  const g = fixture(t); fs.writeFileSync(g.file, "not a database");
  assert.throws(() => g.open(), /database/);
  const h = fixture(t); fs.chmodSync(h.file, 0o400);
  assert.throws(() => h.open(), /readonly|read-only/);
});

test("successful writes/removes return durable receipts and are immediately visible to another owner", t => {
  const f = fixture(t), storage = f.open(), other = f.open();
  assert.deepEqual(storage.set("draft", "complete-private-draft"), { status: "persisted" });
  assert.equal(other.get("draft"), "complete-private-draft");
  assert.deepEqual(storage.remove("draft"), { status: "persisted" });
  assert.equal(other.get("draft"), null);
  assert.equal(f.open().get("draft"), null);
  assert.deepEqual(fs.readdirSync(f.currentDir), ["web-storage.sqlite"]);
});

test("SQLite write/commit failures never acknowledge an unwritten value or damage the previous draft", t => {
  const f = fixture(t), storage = f.open();
  storage.set("draft", "previous-durable-draft");
  const db = new DatabaseSync(f.file);
  // A real SQLite constraint failure after a partial mutation must roll the entire statement back.
  db.exec("CREATE TRIGGER fail_write AFTER UPDATE ON kv BEGIN SELECT RAISE(ABORT,'fixture disk write failure'); END");
  assert.deepEqual(storage.set("draft", "unwritten"), { status: "failed", code: "WRITE_FAILED" });
  assert.equal(storage.get("draft"), "previous-durable-draft");
  db.exec("DROP TRIGGER fail_write; BEGIN; SELECT * FROM kv;");
  // A reader permits BEGIN IMMEDIATE and UPDATE but blocks COMMIT in DELETE journal mode.
  assert.deepEqual(storage.set("draft", "uncommitted"), { status: "failed", code: "WRITE_FAILED" });
  assert.equal(storage.get("draft"), "previous-durable-draft");
  db.exec("ROLLBACK"); db.close();
  assert.equal(f.open().get("draft"), "previous-durable-draft");
  assert.deepEqual(storage.set("draft", "retry"), { status: "persisted" });
});

test("COMMIT and ROLLBACK failure invalidates the owner instead of exposing an unacknowledged draft", t => {
  const f = fixture(t), storage = f.open();
  assert.deepEqual(storage.set("draft", "previous-durable-draft"), { status: "persisted" });
  const exec = DatabaseSync.prototype.exec;
  let owner: DatabaseSync | undefined;
  let failedCommit = false, failedRollback = false;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "BEGIN IMMEDIATE") owner = this;
    if (this === owner && sql === "COMMIT") {
      assert.equal(this.isTransaction, true);
      assert.equal(this.prepare("SELECT value FROM kv WHERE key='draft'").get()?.value, "unacknowledged-ghost");
      failedCommit = true;
      throw new Error("fixture COMMIT failed");
    }
    if (this === owner && sql === "ROLLBACK") {
      failedRollback = true;
      throw new Error("fixture ROLLBACK failed");
    }
    return exec.call(this, sql);
  });
  assert.deepEqual(storage.set("draft", "unacknowledged-ghost"), { status: "failed", code: "WRITE_FAILED" });
  assert.equal(failedCommit, true);
  assert.equal(failedRollback, true);
  assert.throws(() => storage.get("draft"), /READ_FAILED/);
  assert.deepEqual(storage.set("draft", "another-ghost"), { status: "failed", code: "WRITE_FAILED" });
  assert.deepEqual(storage.remove("draft"), { status: "failed", code: "WRITE_FAILED" });
  assert.doesNotThrow(() => { storage.close(); storage.close(); });
  t.mock.restoreAll();
  const reopened = f.open();
  assert.equal(reopened.get("draft"), "previous-durable-draft");
  assert.deepEqual(reopened.set("draft", "recovered"), { status: "persisted" });
});

test("an interrupted process leaves prior canonical SQLite values intact", t => {
  const f = fixture(t); f.open().set("draft", "previous-durable-draft");
  const child = spawnSync(process.execPath, ["-e", "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec(\"BEGIN IMMEDIATE; UPDATE kv SET value='partial' WHERE key='draft'\");process.exit(17)", f.file]);
  assert.equal(child.status, 17);
  assert.equal(f.open().get("draft"), "previous-durable-draft");
});

test("process death during JSON import rolls back both imported rows and completion marker", t => {
  const f = fixture(t); fs.writeFileSync(f.legacy, '{"first":"private","second":"draft"}');
  const script = `const sqlite=require('node:sqlite');const original=sqlite.StatementSync.prototype.run;sqlite.StatementSync.prototype.run=function(...args){const result=original.apply(this,args);if(this.sourceSQL.includes('INSERT OR IGNORE INTO kv'))process.exit(19);return result};require(process.argv[1]).createWebStorage(process.argv[2])`;
  const child = spawnSync(process.execPath, ["-e", script, path.join(__dirname, "../src/web-storage.js"), f.file]);
  assert.equal(child.status, 19, child.stderr.toString());
  const db = new DatabaseSync(f.file);
  assert.equal(db.prepare("SELECT count(*) AS n FROM kv").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM metadata").get()?.n, 0);
  db.close();
  const recovered = f.open();
  assert.equal(recovered.get("first"), "private");
  assert.equal(recovered.get("second"), "draft");
});

test("two processes importing the same canonical file are idempotent", async t => {
  const f = fixture(t); fs.writeFileSync(f.legacy, '{"draft":"private"}');
  const script = "const {createWebStorage}=require(process.argv[1]);const s=createWebStorage(process.argv[2]);if(s.get('draft')!=='private')process.exit(2);s.close()";
  await Promise.all([0, 1].map(() => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, path.join(__dirname, "../src/web-storage.js"), f.file]);
    let errors = ""; child.stderr.on("data", data => { errors += data; });
    child.on("error", reject); child.on("exit", code => code === 0 ? resolve() : reject(new Error(errors)));
  })));
  assert.equal(f.open().get("draft"), "private");
});

test("opening storage tolerates a rollback journal unlinked during its safety check", t => {
  const f = fixture(t);
  f.open().set("draft", "previous-durable-draft");
  const journal = `${f.file}-journal`;
  const lstat = fs.lstatSync;
  let observedUnlink = false;
  t.mock.method(fs, "lstatSync", (file: fs.PathLike) => {
    if (file === journal && !observedUnlink) {
      // macOS lstat can capture the regular inode just as SQLite unlinks it.
      observedUnlink = true;
      const stat = lstat(f.file);
      stat.nlink = 0;
      return stat;
    }
    return lstat(file);
  });
  assert.equal(f.open().get("draft"), "previous-durable-draft");
  assert.equal(observedUnlink, true);
});

test("large histories keep point reads/writes indexed and never reread JSON", t => {
  const f = fixture(t), storage = f.open();
  const db = new DatabaseSync(f.file), insert = db.prepare("INSERT INTO kv VALUES (?,?)");
  db.exec("BEGIN");
  for (let i = 0; i < 20000; i++) insert.run(`session-${i}`, "x".repeat(100));
  db.exec("COMMIT");
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT value FROM kv WHERE key=?").all("session-19999");
  assert.match(String(plan[0].detail), /SEARCH kv USING PRIMARY KEY/);
  assert.doesNotMatch(String(plan[0].detail), /SCAN/);
  db.close();
  fs.writeFileSync(f.legacy, "{not-json");
  const restarted = f.open({ readFileSync: () => { throw new Error("full history read"); } });
  for (let i = 0; i < 100; i++) assert.equal(restarted.get(`session-${i * 199}`), "x".repeat(100));
  assert.deepEqual(restarted.set("single", "changed"), { status: "persisted" });
  assert.equal(storage.get("single"), "changed");
});

test("invalid mutations have explicit failure receipts", t => {
  const storage = fixture(t).open();
  assert.deepEqual(storage.set(1, "value"), { status: "failed", code: "INVALID_ARGUMENT" });
  assert.deepEqual(storage.set("key", {}), { status: "failed", code: "INVALID_ARGUMENT" });
  assert.deepEqual(storage.remove(null), { status: "failed", code: "INVALID_ARGUMENT" });
});

test("synchronous IPC always replies to read/write errors with fixed codes and no private details", t => {
  const storage = fixture(t).open();
  const handlers = new Map<string, (...args: any[]) => void>();
  setupWebStorageIpc({ on: ((channel: string, handler: (...args: any[]) => void) => { handlers.set(channel, handler); }) as Parameters<typeof setupWebStorageIpc>[0]["on"] }, storage);
  storage.close();
  assert.doesNotThrow(() => storage.close());
  for (const operation of ["get", "set", "remove"]) {
    const event = { returnValue: undefined as unknown };
    handlers.get(`anywhere:storage:${operation}`)!(event, "private-key", "private-value");
    assert.deepEqual(event.returnValue, { status: "failed", code: operation === "get" ? "READ_FAILED" : "WRITE_FAILED" });
  }
});

test("canonical database, legacy and journal links cannot escape the profile", t => {
  for (const name of ["web-storage.sqlite", "web-storage.json", "web-storage.sqlite-journal"]) {
    const f = fixture(t), outside = path.join(f.root, "outside");
    fs.writeFileSync(outside, "{}");
    const target = path.join(f.currentDir, name); if (fs.existsSync(target)) fs.unlinkSync(target);
    if (process.platform === "win32") fs.linkSync(outside, target);
    else fs.symlinkSync(outside, target);
    assert.throws(() => name === "web-storage.sqlite" ? initializeWebStorage(f.currentDir) : f.open(), /Unsafe/);
    assert.equal(fs.readFileSync(outside, "utf8"), "{}");
  }
  const f = fixture(t), link = path.join(f.root, "linked-profile"); fs.symlinkSync(f.currentDir, link, "junction");
  assert.throws(() => initializeWebStorage(link), /Unsafe/);
});
