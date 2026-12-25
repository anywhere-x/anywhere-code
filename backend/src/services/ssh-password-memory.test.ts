import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSshPasswords, hasSshPassword, recalledSshPassword, rememberSshPassword, rememberTtlMs, sshPasswordRememberable } from "./ssh-password-memory";

const alice = { host: "192.0.2.5", port: 22, username: "deploy" };
const bob = { host: "192.0.2.5", port: 22, username: "ops" };

describe("remembered SSH passwords", () => {
  beforeEach(() => { clearSshPasswords(); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-08T10:00:00Z")); });
  afterEach(() => { vi.useRealTimers(); clearSshPasswords(); });

  it("supplies a remembered password until thirty minutes have passed", () => {
    const { expires_at } = rememberSshPassword("alice", alice, "pw");
    expect(Date.parse(expires_at)).toBe(Date.now() + rememberTtlMs);
    expect(recalledSshPassword("alice", alice)).toBe("pw");
    vi.setSystemTime(Date.now() + rememberTtlMs - 1);
    expect(recalledSshPassword("alice", alice)).toBe("pw");
    vi.setSystemTime(Date.now() + 1);
    expect(recalledSshPassword("alice", alice)).toBeUndefined();
    expect(hasSshPassword("alice", alice)).toBe(false);
  });

  it("is bound to one owner, host, port and username", () => {
    rememberSshPassword("alice", alice, "pw");
    expect(recalledSshPassword("bob", alice)).toBeUndefined();
    expect(recalledSshPassword("alice", { ...alice, host: "192.0.2.6" })).toBeUndefined();
    expect(recalledSshPassword("alice", { ...alice, port: 2222 })).toBeUndefined();
    expect(recalledSshPassword("alice", bob)).toBeUndefined();
    expect(recalledSshPassword("alice", alice)).toBe("pw");
  });

  it("never keeps a root password", () => {
    expect(sshPasswordRememberable("root")).toBe(false);
    expect(sshPasswordRememberable("ubuntu")).toBe(true);
    expect(() => rememberSshPassword("alice", { ...alice, username: "root" }, "pw")).toThrow(expect.objectContaining({ code: "SSH_PASSWORD_REMEMBER_REFUSED" }));
    expect(recalledSshPassword("alice", { ...alice, username: "root" })).toBeUndefined();
  });

  it("replacing a password restarts its thirty minutes", () => {
    rememberSshPassword("alice", alice, "old");
    vi.setSystemTime(Date.now() + 1000 * 60 * 10);
    rememberSshPassword("alice", alice, "new");
    vi.setSystemTime(Date.now() + 1000 * 60 * 25);
    expect(recalledSshPassword("alice", alice)).toBe("new");
  });

  it("keeps at most a bounded number of entries, dropping expired ones first", () => {
    for (let index = 0; index < 64; index++) rememberSshPassword("alice", { ...alice, username: `user${index}` }, `pw${index}`);
    expect(recalledSshPassword("alice", { ...alice, username: "user0" })).toBe("pw0");
    rememberSshPassword("alice", alice, "late");
    // Still full, and every entry is live: the oldest live entry makes room, and the count does not grow.
    const live = Array.from({ length: 64 }, (_, index) => hasSshPassword("alice", { ...alice, username: `user${index}` })).filter(Boolean).length;
    expect(live).toBe(63);
    expect(recalledSshPassword("alice", alice)).toBe("late");
  });
});
