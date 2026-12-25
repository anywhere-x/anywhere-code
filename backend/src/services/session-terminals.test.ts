import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, close: vi.fn(), factory: vi.fn() }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("./device-runtime-client", () => ({ connectProductDevice: (...args: unknown[]) => state.factory(...args), connectTerminalDevice: (row: { device_id: string; owner_user_id: string; root: string; id: string }) => state.factory(row.device_id, row.owner_user_id, row.root, { authorizationContextId: row.id }) }));
import { closeSessionTerminals, withSessionTerminalLock } from "./session-terminals";
beforeEach(() => {
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL); state.close.mockReset(); state.factory.mockReturnValue({ terminalClose: state.close });
  const add = state.db.prepare("INSERT INTO terminals (id, owner_user_id, session_id, device_id, stable_device_id, runtime_instance_id, runtime_terminal_id, root, state, created_at, updated_at) VALUES (?, ?, 'session', 'local', 'stable-local', 'runtime-instance', ?, '/tmp', 'running', 'now', 'now')");
  add.run("a", "alice", "runtime-a"); add.run("b", "bob", "runtime-b");
});
afterEach(() => state.db.close());
it("serializes open and delete per session without blocking other owners, and releases after failures", async () => {
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const sequence: string[] = [];
  const opening = withSessionTerminalLock("session", "alice", async () => { sequence.push("open"); await gate; sequence.push("published"); });
  const deleting = withSessionTerminalLock("session", "alice", async () => { sequence.push("delete"); });
  await withSessionTerminalLock("session", "bob", async () => { sequence.push("other-owner"); });
  expect(sequence).toEqual(["open", "other-owner"]);
  unblock(); await Promise.all([opening, deleting]);
  expect(sequence).toEqual(["open", "other-owner", "published", "delete"]);
  await expect(withSessionTerminalLock("session", "alice", async () => { throw new Error("failed"); })).rejects.toThrow("failed");
  await withSessionTerminalLock("session", "alice", async () => { sequence.push("retry"); });
  expect(sequence.at(-1)).toBe("retry");
});
it("closes only the session owner's shells before removal", async () => {
  state.close.mockResolvedValue({ state: "closed" });
  await closeSessionTerminals("session", "alice");
  expect(state.close).toHaveBeenCalledExactlyOnceWith("runtime-a");
  expect(state.db.prepare("SELECT state FROM terminals WHERE id='a'").get()).toEqual({ state: "closed" });
  expect(state.db.prepare("SELECT state FROM terminals WHERE id='b'").get()).toEqual({ state: "running" });
});
it("rejects an unavailable device without pretending to have closed its shell", async () => {
  state.close.mockRejectedValue(Object.assign(new Error("offline"), { code: "DEVICE_UNAVAILABLE" }));
  await expect(closeSessionTerminals("session", "alice")).rejects.toThrow("offline");
  expect(state.db.prepare("SELECT state FROM terminals WHERE id='a'").get()).toEqual({ state: "running" });
});
it("rejects an unconfirmed running close response and retains the shell for cleanup retry", async () => {
  state.close.mockResolvedValue({ state: "running" });
  await expect(closeSessionTerminals("session", "alice")).rejects.toThrow(expect.objectContaining({ code: "TERMINAL_CLOSE_UNCONFIRMED" }));
  expect(state.db.prepare("SELECT state FROM terminals WHERE id='a'").get()).toEqual({ state: "running" });
});
it("cleans already missing shells idempotently", async () => {
  state.close.mockRejectedValue(Object.assign(new Error("gone"), { code: "TERMINAL_NOT_FOUND" }));
  await closeSessionTerminals("session", "alice"); await closeSessionTerminals("session", "alice");
  expect(state.close).toHaveBeenCalledOnce();
  expect(state.db.prepare("SELECT state FROM terminals WHERE id='a'").get()).toEqual({ state: "lost" });
});
