/** Exercise the real Rust backend entry, registration and shutdown in isolated profiles. */
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { CURRENT_SCHEMA_VERSION, SCHEMA_SQL } from "../../db/schema";
import { createRustBackendFixture } from "../../../test-fixtures/rust-backend";

it("real backend initializes without a flag, restarts unchanged, and refuses a lost identity beside engine.db", async () => {
  const fixture = createRustBackendFixture("entry-fixture");
  try {
    await fixture.launch(true);
    const identityPath = path.join(fixture.root, "engine", "local-identity.json");
    const identity = fs.readFileSync(identityPath);
    expect(fs.existsSync(path.join(fixture.root, "engine", "engine.db"))).toBe(true);
    expect(await fixture.stop()).toBe(0);
    await fixture.launch(true);
    expect(fs.readFileSync(identityPath)).toEqual(identity);
    expect(await fixture.stop()).toBe(0);
    fs.unlinkSync(identityPath);
    expect(await fixture.launch(false)).toBe(1);
    expect(fixture.output()).toContain("Missing local engine identity requires offline profile confirmation");
    expect(fs.existsSync(identityPath)).toBe(false);
    const corrupt = "{invalid identity";
    fs.writeFileSync(identityPath, corrupt);
    expect(await fixture.launch(false)).toBe(1);
    expect(fs.readFileSync(identityPath, "utf8")).toBe(corrupt);
    fs.unlinkSync(identityPath);
    const linked = path.join(path.dirname(fixture.root), "linked-identity.json");
    const linkedPayload = process.platform === "win32" ? path.join(linked, "identity.json") : linked;
    if (process.platform === "win32") fs.mkdirSync(linked);
    fs.writeFileSync(linkedPayload, identity);
    // A directory junction exercises reparse validation without Windows file-symlink privilege.
    fs.symlinkSync(linked, identityPath, process.platform === "win32" ? "junction" : "file");
    expect(await fixture.launch(false)).toBe(1);
    expect(fs.lstatSync(identityPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(linkedPayload)).toEqual(identity);
    expect(fs.existsSync(path.join(fixture.home, ".anywhere-code"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, ".anywhere-code-dev"))).toBe(false);
  } finally { await fixture.cleanup(); }
}, 60_000);

it("real backend recovers a failed first launch with an empty product baseline and an empty engine directory", async () => {
  const fixture = createRustBackendFixture("retry-fixture");
  try {
    // The engine directory exists and holds nothing: the backend itself creates the identity in it on
    // its first start. No other launcher creates an engine directory ahead of the backend.
    fs.mkdirSync(path.join(fixture.root, "engine"), { recursive: true });
    const db = new Database(path.join(fixture.root, "product.db"));
    try {
      db.exec(SCHEMA_SQL);
      expect(db.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    } finally { db.close(); }
    const identityPath = path.join(fixture.root, "engine", "local-identity.json");
    await fixture.launch(true);
    expect(fs.existsSync(identityPath)).toBe(true);
    expect(await fixture.stop()).toBe(0);
  } finally { await fixture.cleanup(); }
}, 30_000);
